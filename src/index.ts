/**
 * pi-agx: a Pi extension that registers the `agx` provider so Pi's model
 * picker can reach Google Gemini (via the local agx gateway) or any remote
 * gateway that speaks the Anthropic Messages or OpenAI Completions API.
 *
 * All gateway work is best-effort: an unreachable gateway or missing Python
 * never throws into Pi and never blocks startup for longer than a short bound.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  checkGatewayHealth,
  DEFAULT_FALLBACK_MODELS,
  ensureLocalGateway,
  fetchLiveModels,
  normalizeBaseUrl,
  redactSecrets,
  resolveEndpoint,
  startLocalGateway,
  stopLocalGateway,
  type LocalGatewayState,
  type PiModelDef,
  type ResolvedEndpoint,
} from "./gateway.ts";
import {
  detectPython,
  getAgxHomeDir,
  getPiAgxConfigPath,
  hasLocalCookie,
  loadPiAgxConfig,
  maskSecret,
  readLocalAgxAccount,
  readLocalGatewayConfig,
  PI_AGX_VERSION,
  runAgx,
  savePiAgxConfig,
  type AgxApi,
  type PiAgxConfig,
} from "./runtime.ts";

export { DEFAULT_FALLBACK_MODELS, normalizeBaseUrl, buildModelsUrl, mapGatewayModelsToPi } from "./gateway.ts";

export const PROVIDER_ID = "agx";
/** Placeholder key so the provider registers cleanly before the user logs in. */
export const NOT_LOGGED_IN_KEY = "agx-not-logged-in";

/** Hard bound for startup network work so Pi never waits on a slow gateway. */
const STARTUP_TIMEOUT_MS = 2500;
const STARTUP_GATEWAY_POLL_MS = 2500;
const COMMAND_TIMEOUT_MS = 15000;

type NotifyLevel = "info" | "warning" | "error";

interface UiContext {
  hasUI?: boolean;
  model?: { provider?: string };
  ui?: {
    notify?: (message: string, level?: string) => void;
    input?: (title: string, placeholder?: string) => Promise<string | undefined>;
    select?: (title: string, options: string[]) => Promise<string | undefined>;
    setStatus?: (key: string, text: string | undefined) => void;
  };
}

function updateStatusBadge(
  ctx: UiContext | undefined,
  cfg: PiAgxConfig,
  providerId: string | undefined,
): void {
  try {
    if (typeof ctx?.ui?.setStatus !== "function") return;
    if (providerId !== PROVIDER_ID) {
      ctx.ui.setStatus(PROVIDER_ID, undefined);
      return;
    }
    if (cfg.mode === "remote") {
      ctx.ui.setStatus(PROVIDER_ID, "agx: remote");
      return;
    }
    if (!hasLocalCookie()) {
      ctx.ui.setStatus(PROVIDER_ID, "agx: logged out");
      return;
    }
    const account = readLocalAgxAccount();
    const label = account?.authuser ? `agx: u${account.authuser} · local` : "agx: local";
    ctx.ui.setStatus(PROVIDER_ID, label);
  } catch {
    // UI status failures must never break session or command handling.
  }
}

function notify(ctx: UiContext | undefined, message: string, level: NotifyLevel = "info"): void {
  try {
    // Pi only renders notifications when an interactive UI is attached; a
    // headless run (pi -p) still exposes ctx.ui.notify but drops the text.
    if (ctx?.hasUI !== false && typeof ctx?.ui?.notify === "function") {
      ctx.ui.notify(message, level);
      return;
    }
  } catch {
    // UI failures must never break command handling.
  }
  // Headless runs (pi -p) have no notification surface, so print instead of
  // silently dropping the report.
  const line = level === "info" ? message : "[" + level + "] " + message;
  if (level === "info") console.log(line);
  else console.error(line);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run `fn` with an abort deadline; resolves with `fallback` instead of throwing. */
async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number, fallback: T): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), ms);
  timer.unref?.();
  try {
    return await fn(controller.signal);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Register (or re-register) the `agx` provider. Re-registering replaces the
 * previous definition immediately, so commands can hot-swap models or switch
 * protocols without a `/reload`.
 */
export function registerAgxProvider(
  pi: Pick<ExtensionAPI, "registerProvider">,
  _cfg: PiAgxConfig,
  models: PiModelDef[],
  endpoint: ResolvedEndpoint,
): void {
  const baseUrl = normalizeBaseUrl(endpoint.baseUrl, endpoint.api);
  const apiKey = endpoint.apiKey.trim() || NOT_LOGGED_IN_KEY;
  pi.registerProvider(PROVIDER_ID, {
    name: "AGX (Gemini Web)",
    baseUrl,
    apiKey,
    api: endpoint.api,
    models: models.length > 0 ? models : DEFAULT_FALLBACK_MODELS,
    refreshModels: async ({ signal }: { signal: AbortSignal }) => {
      if (endpoint.apiKey.trim() === "") return undefined;
      try {
        return await fetchLiveModels(baseUrl, endpoint.apiKey, signal);
      } catch {
        // Keep the registered catalog when the gateway is momentarily unreachable.
        return undefined;
      }
    },
  });
}

interface LiveCatalog {
  models: PiModelDef[];
  gateway?: LocalGatewayState;
}

/**
 * Resolve the model catalog for `cfg` with bounded work. Local mode reuses a
 * running gateway or (when allowed) starts one; remote mode uses the live list.
 */
async function loadCatalog(
  cfg: PiAgxConfig,
  opts: { allowStart: boolean; timeoutMs: number },
): Promise<LiveCatalog> {
  const endpoint = resolveEndpoint(cfg);
  if (cfg.mode === "remote") {
    const health = await withTimeout(
      (signal) => checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey, signal),
      opts.timeoutMs,
      { ok: false, models: [] as PiModelDef[], error: "timeout" },
    );
    return { models: health.models.length > 0 ? health.models : DEFAULT_FALLBACK_MODELS };
  }
  if (!hasLocalCookie()) return { models: DEFAULT_FALLBACK_MODELS };
  if (!opts.allowStart) {
    const health = await withTimeout(
      (signal) => checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey, signal),
      opts.timeoutMs,
      { ok: false, models: [] as PiModelDef[], error: "timeout" },
    );
    return { models: health.models.length > 0 ? health.models : DEFAULT_FALLBACK_MODELS };
  }
  const gateway = await withTimeout(
    (signal) => ensureLocalGateway(cfg, { signal, pollMs: STARTUP_GATEWAY_POLL_MS }),
    opts.timeoutMs,
    { running: false, baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, models: [] as PiModelDef[], error: "timeout" },
  );
  return { models: gateway.models.length > 0 ? gateway.models : DEFAULT_FALLBACK_MODELS, gateway };
}

/** Parse `/agx login` arguments: optional `chrome`/`paste`, `--browser <name>`, and `--authuser <n>`. */
export function parseLoginArgs(
  tokens: string[],
  cfg: PiAgxConfig,
): { mode: "chrome" | "paste"; browser: string; authuser?: string } {
  let mode: "chrome" | "paste" = "chrome";
  let browser = cfg.browser;
  let authuser: string | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "paste") mode = "paste";
    else if (token === "chrome" || token === "browser") mode = "chrome";
    else if (token === "--browser" || token === "-b") {
      const value = tokens[i + 1];
      if (value) {
        browser = value;
        i += 1;
      }
    } else if (token.startsWith("--browser=")) browser = token.slice("--browser=".length);
    else if (token === "--authuser" || token === "-u") {
      const value = tokens[i + 1];
      if (value && /^\d+$/.test(value)) {
        authuser = value;
        i += 1;
      }
    } else if (token.startsWith("--authuser=")) {
      const value = token.slice("--authuser=".length);
      if (/^\d+$/.test(value)) authuser = value;
    } else if (/^u\d+$/i.test(token)) {
      authuser = token.slice(1);
    } else if (!token.startsWith("-") && /^[a-z0-9_-]+$/i.test(token) && !browser) {
      browser = token;
    }
  }
  return { mode, browser, authuser };
}

/** Rank a successful `agx login` output by highest available Gemini model tier and extract masked email. */
export function scoreLoginOutput(output: string): { score: number; tierLabel: string; email?: string } {
  const emailMatch = /email=([^\s|]+)/i.exec(output);
  const email = emailMatch?.[1]?.trim();
  if (/MODE_CATEGORY_ULTRA|\b4 Carbon\b/i.test(output)) return { score: 300, tierLabel: "Ultra (4 Carbon)", email };
  if (/MODE_CATEGORY_PRO|\b4 Neon\b/i.test(output)) return { score: 200, tierLabel: "Pro (4 Neon)", email };
  if (/MODE_CATEGORY_FAST|\b4 Hydrogen\b/i.test(output)) return { score: 100, tierLabel: "Fast (4 Hydrogen)", email };
  return { score: 50, tierLabel: "Auto", email };
}

/** Never echo pasted cookies or cURL text; only a coarse descriptor. */
function describePaste(text: string): string {
  return /-H\s+|curl/i.test(text) ? "cURL command" : "cookie string";
}

export default function piAgxExtension(pi: ExtensionAPI): void {
  let cfg = loadPiAgxConfig();
  let activeProviderId: string | undefined;
  const configPath = getPiAgxConfigPath();

  const persist = (next: Partial<PiAgxConfig>): void => {
    cfg = { ...cfg, ...next };
    savePiAgxConfig(cfg, configPath);
  };

  /** Re-resolve the endpoint and push freshly loaded models to the provider. */
  const refreshProvider = async (models: PiModelDef[] = DEFAULT_FALLBACK_MODELS): Promise<void> => {
    registerAgxProvider(pi, cfg, models.length > 0 ? models : DEFAULT_FALLBACK_MODELS, resolveEndpoint(cfg));
  };

  const liveModels = async (): Promise<PiModelDef[]> => {
    const endpoint = resolveEndpoint(cfg);
    try {
      return await fetchLiveModels(endpoint.baseUrl, endpoint.apiKey);
    } catch {
      return DEFAULT_FALLBACK_MODELS;
    }
  };

  // Register immediately with the fallback catalog so the provider exists even
  // in non-interactive runs; startup work below may replace the model list.
  void refreshProvider(DEFAULT_FALLBACK_MODELS);

  const onStartup = async (ctx: UiContext): Promise<void> => {
    cfg = loadPiAgxConfig(configPath);
    activeProviderId = ctx.model?.provider;
    try {
      const allowStart = cfg.mode === "local" && cfg.autoStart && hasLocalCookie();
      const needsWork = cfg.mode === "remote" ? Boolean(cfg.remoteUrl) : allowStart || hasLocalCookie();
      if (!needsWork) {
        await refreshProvider(DEFAULT_FALLBACK_MODELS);
        return;
      }
      const catalog = await loadCatalog(cfg, { allowStart, timeoutMs: STARTUP_TIMEOUT_MS });
      await refreshProvider(catalog.models);
      if (catalog.gateway && !catalog.gateway.running && catalog.gateway.error && /agx gateway start failed/.test(catalog.gateway.error)) {
        notify(ctx, `pi-agx: ${catalog.gateway.error}`, "warning");
      }
    } catch (err) {
      await refreshProvider(DEFAULT_FALLBACK_MODELS);
      notify(ctx, `pi-agx: startup check failed (${errText(err)})`, "warning");
    } finally {
      updateStatusBadge(ctx, cfg, activeProviderId);
    }
  };

  // Async work runs here (not in the factory) so Pi startup is not blocked.
  pi.on("session_start", async (_event: unknown, ctx: unknown) => {
    await onStartup((ctx ?? {}) as UiContext);
  });

  pi.on("model_select", (event: unknown, ctx: unknown) => {
    const modelEvent = (event ?? {}) as { model?: { provider?: string } };
    const ui = (ctx ?? {}) as UiContext;
    activeProviderId = modelEvent.model?.provider ?? ui.model?.provider;
    updateStatusBadge(ui, cfg, activeProviderId);
  });

  const statusReport = async (): Promise<string> => {
    const python = await detectPython();
    const endpoint = resolveEndpoint(cfg);
    const localCfg = readLocalGatewayConfig();
    const health =
      cfg.mode === "remote" || hasLocalCookie()
        ? await checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey)
        : { ok: false, models: [] as PiModelDef[], error: "not logged in" };
    const lines = [
      `pi-agx ${PI_AGX_VERSION}`,
      `mode: ${cfg.mode}${cfg.mode === "remote" && cfg.remoteUrl ? ` (${endpoint.baseUrl})` : ""}`,
      `python: ${python ? `${python.version} (${[python.command, ...python.prefixArgs].join(" ")})` : "not found"}`,
      `cookie: ${hasLocalCookie() ? "present" : "missing"} (agx home: ${getAgxHomeDir()})`,
      `gateway: ${health.ok ? "healthy" : `unreachable${health.error ? ` (${health.error})` : ""}`}`,
      `baseUrl: ${endpoint.baseUrl}`,
      `api: ${endpoint.api}`,
      `apiKey: ${maskSecret(endpoint.apiKey)}`,
      `models: ${health.models.length > 0 ? health.models.length : DEFAULT_FALLBACK_MODELS.length}${health.models.length > 0 ? "" : " (fallback)"}`,
      `config: ${configPath}`,
    ];
    if (localCfg) lines.push(`local port: ${localCfg.port}`);
    return lines.join("\n");
  };

  const runLogin = async (args: string[], ctx: UiContext): Promise<boolean> => {
    const { mode, browser, authuser } = parseLoginArgs(args, cfg);
    if (mode === "paste") {
      if (!ctx.hasUI || !ctx.ui?.input) {
        notify(ctx, "pi-agx: paste login needs an interactive UI. Run `pi-agx login` in a terminal instead.", "warning");
        return false;
      }
      const pasted = await ctx.ui.input("Paste Gemini Cookie or Copy-as-cURL string", "cookie: ... or curl ...");
      if (!pasted || !pasted.trim()) return false;
      notify(ctx, `pi-agx: importing ${describePaste(pasted)} from stdin...`);
      const pasteArgs = ["login", "--from-stdin"];
      if (authuser) pasteArgs.push("--authuser", authuser);
      const result = await runAgx(pasteArgs, { stdin: pasted, timeoutMs: 120000 });
      if (result.code !== 0) {
        notify(ctx, `pi-agx: login failed (exit ${result.code}): ${redactSecrets(lastLine(result.stderr || result.stdout), pasted)}`, "error");
        return false;
      }
      return true;
    }

    // Browser scan: `agx login --chrome [--browser <name>] [--authuser <n>]`.
    const runBrowserScan = async (slot?: string) => {
      const loginArgs = ["login", "--chrome"];
      if (browser && browser !== "auto") loginArgs.push("--browser", browser);
      if (slot) loginArgs.push("--authuser", slot);
      return await runAgx(loginArgs, { timeoutMs: 120000 });
    };

    if (authuser) {
      notify(ctx, `pi-agx: scanning browser for a Gemini session${browser ? ` (${browser})` : ""} [authuser=${authuser}]...`);
      const result = await runBrowserScan(authuser);
      if (result.code === 0) {
        await runAgx(["config", "set", "auth.authuser", authuser], { timeoutMs: 15000 });
        const ranked = scoreLoginOutput(`${result.stdout}\n${result.stderr}`);
        notify(ctx, `pi-agx: logged in with authuser=${authuser} (${ranked.tierLabel}).`, "info");
        return true;
      }
      const detail = lastLine(result.stderr || result.stdout);
      notify(ctx, `pi-agx: login failed for authuser=${authuser} (exit ${result.code})${detail ? `: ${detail}` : ""}`, "error");
      return false;
    }

    // Multi-account auto-selection: probe slots 0..2, rank by tier
    // (Ultra/4 Carbon > Pro/4 Neon > Fast/4 Hydrogen > Auto), and let the user
    // pick interactively when multiple Google accounts are signed in.
    notify(ctx, `pi-agx: scanning browser for Gemini accounts${browser ? ` (${browser})` : ""} (probing slots 0-2)...`);
    const candidates: Array<{ slot: string; score: number; tierLabel: string; email?: string }> = [];
    let lastResult = await runBrowserScan("0");
    if (lastResult.code === 0) {
      candidates.push({ slot: "0", ...scoreLoginOutput(`${lastResult.stdout}\n${lastResult.stderr}`) });
    }
    for (const slot of ["1", "2"]) {
      const probe = await runBrowserScan(slot);
      if (probe.code === 0) {
        candidates.push({ slot, ...scoreLoginOutput(`${probe.stdout}\n${probe.stderr}`) });
      } else if (candidates.length === 0) {
        lastResult = probe;
      }
    }

    if (candidates.length > 0) {
      const lastSyncedSlot = candidates.at(-1)?.slot;
      candidates.sort((a, b) => b.score - a.score || Number(a.slot) - Number(b.slot));
      let winner = candidates[0]!;

      if (candidates.length > 1 && ctx.hasUI && typeof ctx.ui?.select === "function") {
        const labels = candidates.map((c, idx) => {
          const who = c.email ? ` (${c.email})` : "";
          const rec = idx === 0 ? " (Recommended)" : "";
          return `u${c.slot}${who}: ${c.tierLabel}${rec}`;
        });
        const picked = await ctx.ui.select("Select Google account for AGX", labels);
        if (!picked) {
          notify(ctx, "pi-agx: account selection cancelled.", "info");
          return false;
        }
        const pickedIdx = labels.indexOf(picked);
        if (pickedIdx >= 0 && candidates[pickedIdx]) {
          winner = candidates[pickedIdx]!;
        }
      }

      // Re-sync the chosen slot if a later probe overwrote session_state.json.
      if (winner.slot !== lastSyncedSlot) {
        await runBrowserScan(winner.slot);
      }
      await runAgx(["config", "set", "auth.authuser", winner.slot], { timeoutMs: 15000 });
      const who = winner.email ? ` (${winner.email})` : "";
      notify(
        ctx,
        `pi-agx: using authuser=${winner.slot}${who} [${winner.tierLabel}]. Run /agx accounts anytime to switch.`,
        "info",
      );
      return true;
    }

    const detail = lastLine(lastResult.stderr || lastResult.stdout);
    if (ctx.hasUI && ctx.ui?.input) {
      const retry = await ctx.ui.input(`Browser login failed${detail ? `: ${detail}` : ""}. Paste a Cookie or Copy-as-cURL string instead (empty to cancel)`, "cookie: ... or curl ...");
      if (retry && retry.trim()) {
        const pasted = await runAgx(["login", "--from-stdin"], { stdin: retry, timeoutMs: 120000 });
        if (pasted.code === 0) return true;
        notify(ctx, `pi-agx: paste login failed (exit ${pasted.code}): ${lastLine(pasted.stderr || pasted.stdout)}`, "error");
      }
    }
    notify(ctx, `pi-agx: login failed (exit ${lastResult.code})${detail ? `: ${detail}` : ""}`, "error");
    return false;
  };

  const afterLogin = async (ctx: UiContext): Promise<void> => {
    notify(ctx, "pi-agx: logged in. Starting local gateway...");
    const gateway = await ensureLocalGateway(cfg, { pollMs: 5000 });
    await refreshProvider(gateway.models);
    updateStatusBadge(ctx, cfg, ctx.model?.provider ?? activeProviderId);
    if (gateway.running) notify(ctx, `pi-agx: gateway ready at ${gateway.baseUrl} with ${gateway.models.length} models`, "info");
    else notify(ctx, `pi-agx: ${gateway.error ?? "gateway not running"}`, "warning");
  };

  const gatewayCommand = async (action: "start" | "stop" | "restart", ctx: UiContext): Promise<void> => {
    if (!hasLocalCookie()) {
      notify(ctx, "pi-agx: not logged in. Run /agx login first.", "warning");
      return;
    }
    if (action === "stop" || action === "restart") {
      const stopped = await stopLocalGateway();
      notify(ctx, stopped.code === 0 ? "pi-agx: gateway stopped" : `pi-agx: gateway stop exited ${stopped.code}`);
      if (action === "stop") {
        await refreshProvider(DEFAULT_FALLBACK_MODELS);
        return;
      }
    }
    notify(ctx, "pi-agx: starting gateway...");
    const started = await startLocalGateway(cfg.port);
    if (started.code !== 0) {
      notify(ctx, `pi-agx: gateway start failed: ${lastLine(started.output)}`, "error");
      return;
    }
    const gateway = await ensureLocalGateway(cfg, { pollMs: 5000 });
    await refreshProvider(gateway.models);
    notify(ctx, gateway.running ? `pi-agx: gateway ready at ${gateway.baseUrl} (${gateway.models.length} models)` : `pi-agx: ${gateway.error}`, gateway.running ? "info" : "warning");
  };

  const remoteCommand = async (tokens: string[], ctx: UiContext): Promise<void> => {
    const url = tokens[0];
    if (!url) {
      notify(ctx, "pi-agx: usage: /agx remote <url> [apiKey]", "warning");
      return;
    }
    const apiKey = tokens[1] ?? "";
    const candidate: PiAgxConfig = { ...cfg, mode: "remote", remoteUrl: url, remoteApiKey: apiKey };
    const endpoint = resolveEndpoint(candidate);
    const health = await checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey);
    persist({ mode: "remote", remoteUrl: url, remoteApiKey: apiKey });
    await refreshProvider(health.models.length > 0 ? health.models : DEFAULT_FALLBACK_MODELS);
    updateStatusBadge(ctx, cfg, ctx.model?.provider ?? activeProviderId);
    if (health.ok) notify(ctx, `pi-agx: remote gateway at ${endpoint.baseUrl} is healthy (${health.models.length} models)`, "info");
    else notify(ctx, `pi-agx: remote saved, but health check failed: ${health.error ?? "unknown error"}`, "warning");
  };

  const localCommand = async (ctx: UiContext): Promise<void> => {
    persist({ mode: "local" });
    const catalog = await loadCatalog(cfg, { allowStart: true, timeoutMs: COMMAND_TIMEOUT_MS });
    await refreshProvider(catalog.models);
    updateStatusBadge(ctx, cfg, ctx.model?.provider ?? activeProviderId);
    const endpoint = resolveEndpoint(cfg);
    notify(ctx, `pi-agx: local mode -> ${endpoint.baseUrl} (${catalog.models.length} models)`, "info");
  };

  const protocolCommand = async (tokens: string[], ctx: UiContext): Promise<void> => {
    const arg = (tokens[0] ?? "").toLowerCase();
    let api: AgxApi;
    if (arg === "anthropic" || arg === "anthropic-messages") api = "anthropic-messages";
    else if (arg === "openai" || arg === "openai-completions") api = "openai-completions";
    else {
      notify(ctx, `pi-agx: usage: /agx protocol <anthropic|openai> (current: ${cfg.api})`, "warning");
      return;
    }
    persist({ api });
    await refreshProvider(await liveModels());
    const endpoint = resolveEndpoint(cfg);
    notify(ctx, `pi-agx: protocol set to ${api} (${endpoint.baseUrl})`, "info");
  };

  const menuCommand = async (ctx: UiContext): Promise<void> => {
    if (!ctx.hasUI || typeof ctx.ui?.select !== "function") {
      notify(ctx, "pi-agx: subcommands: status, login, logout, start, stop, restart, models, remote, local, protocol, menu", "info");
      return;
    }
    const options = [
      "Status",
      "Switch Google account",
      "Refresh models",
      "Restart gateway",
      "Toggle protocol (anthropic/openai)",
    ];
    const picked = await ctx.ui.select("AGX Menu", options);
    if (!picked) return;
    switch (picked) {
      case "Status": {
        notify(ctx, await statusReport());
        break;
      }
      case "Switch Google account": {
        const ok = await runLogin([], ctx);
        if (ok) await afterLogin(ctx);
        break;
      }
      case "Refresh models": {
        const models = await liveModels();
        await refreshProvider(models);
        notify(ctx, `pi-agx: ${models.length} models: ${models.map((m) => m.id).join(", ")}`, "info");
        break;
      }
      case "Restart gateway": {
        await gatewayCommand("restart", ctx);
        break;
      }
      case "Toggle protocol (anthropic/openai)": {
        const nextApi = cfg.api === "anthropic-messages" ? "openai" : "anthropic";
        await protocolCommand([nextApi], ctx);
        break;
      }
    }
  };

  pi.registerCommand("agx", {
    description: "Manage AGX (Gemini via agx): menu, status, login, start/stop/restart, models, remote, local, protocol",
    getArgumentCompletions: (prefix: string) => {
      const subcommands = ["menu", "status", "login", "logout", "start", "stop", "restart", "models", "remote", "local", "protocol"];
      const items = subcommands
        .filter((name) => name.startsWith(prefix.trim()))
        .map((name) => ({ value: name, label: name }));
      return items.length > 0 ? items : null;
    },
    handler: async (rawArgs: string, ctx: unknown) => {
      const ui = (ctx ?? {}) as UiContext;
      const tokens = String(rawArgs ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const sub = (tokens[0] ?? "status").toLowerCase();
      const rest = tokens.slice(1);
      try {
        cfg = loadPiAgxConfig(configPath);
        switch (sub) {
          case "status": {
            const report = await statusReport();
            notify(ui, report);
            break;
          }
          case "login":
          case "accounts":
          case "switch": {
            const ok = await runLogin(rest, ui);
            if (ok) await afterLogin(ui);
            break;
          }
          case "logout": {
            // Removing the cookie is destructive; only do it when explicitly confirmed.
            const confirmed = await confirmLogout(ui);
            if (!confirmed) break;
            const { unlinkSync } = await import("node:fs");
            try {
              unlinkSync(`${getAgxHomeDir()}/cookie.txt`);
              notify(ui, "pi-agx: local cookie removed", "info");
            } catch {
              notify(ui, "pi-agx: no stored cookie to remove", "warning");
            }
            await stopLocalGateway();
            await refreshProvider(DEFAULT_FALLBACK_MODELS);
            updateStatusBadge(ui, cfg, ui.model?.provider ?? activeProviderId);
            break;
          }
          case "start":
          case "stop":
          case "restart": {
            await gatewayCommand(sub, ui);
            break;
          }
          case "models": {
            const models = await liveModels();
            await refreshProvider(models);
            notify(ui, `pi-agx: ${models.length} models: ${models.map((m) => m.id).join(", ")}`, "info");
            break;
          }
          case "remote": {
            await remoteCommand(rest, ui);
            break;
          }
          case "local": {
            await localCommand(ui);
            break;
          }
          case "protocol": {
            await protocolCommand(rest, ui);
            break;
          }
          case "menu": {
            await menuCommand(ui);
            break;
          }
          default: {
            notify(ui, `pi-agx: unknown subcommand "${sub}". Try /agx menu, status, login, start, stop, restart, models, remote, local, protocol`, "warning");
          }
        }
      } catch (err) {
        notify(ui, `pi-agx: ${redactSecrets(errText(err), cfg.remoteApiKey, resolveEndpoint(cfg).apiKey)}`, "error");
      }
    },
  });

  async function confirmLogout(ctx: UiContext): Promise<boolean> {
    const confirmFn = (ctx.ui as { confirm?: (title: string, message: string) => Promise<boolean> } | undefined)?.confirm;
    if (!ctx.hasUI || !confirmFn) return false;
    try {
      return await confirmFn.call(ctx.ui, "Log out of AGX?", "This removes the stored Gemini cookie and stops the local gateway.");
    } catch {
      return false;
    }
  }

}

function lastLine(text: string): string {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1]! : "";
}
