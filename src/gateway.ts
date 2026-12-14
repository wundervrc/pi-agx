/**
 * Gateway knowledge for pi-agx: model shaping, URL normalization, live model
 * discovery, health checks and local gateway lifecycle.
 */
import {
  DEFAULT_PORT,
  getAgxHomeDir,
  hasLocalCookie,
  maskSecret,
  readLocalGatewayConfig,
  runAgx,
  sleep,
  type AgxApi,
  type PiAgxConfig,
} from "./runtime.ts";

export interface PiModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** A Pi chat model definition as passed to `pi.registerProvider({ models })`. */
export interface PiModelDef {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: PiModelCost;
  contextWindow: number;
  maxTokens: number;
}

export const FREE_COST: PiModelCost = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** Default context window when a gateway does not advertise one. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
/** Default output limit when a gateway does not advertise one. */
export const DEFAULT_MAX_TOKENS = 65536;

function model(id: string, name: string, reasoning: boolean): PiModelDef {
  return {
    id,
    name,
    reasoning,
    input: ["text"],
    cost: { ...FREE_COST },
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}

/** Models shown when the gateway cannot be reached; kept in sync with agx's own presets. */
export const DEFAULT_FALLBACK_MODELS: PiModelDef[] = [
  model("gemini-4-neon", "Gemini 4 Neon (AGX)", true),
  model("gemini-4-carbon", "Gemini 4 Carbon (AGX)", true),
  model("gemini-4-hydrogen", "Gemini 4 Hydrogen (AGX)", false),
];

const REASONING_PATTERN = /carbon|neon|pro|ultra|thinking|high|xhigh|max/i;
const NON_REASONING_PATTERN = /fast|hydrogen|flash/i;
const REASONING_SUFFIX_PATTERN = /(thinking|reasoning|xhigh|high|max|deep-think|extended)$/i;

/**
 * Whether a gateway model id should be marked as supporting reasoning.
 *
 * Explicit reasoning tiers (carbon / neon / pro / ultra / thinking / *-high /
 * *-max) win first, because those slugs describe the model itself. Only when
 * no reasoning hint is present does a fast/hydrogen/flash hint mark the model
 * as non-reasoning; a flash model with a `-thinking` suffix still reasons.
 */
export function inferReasoning(id: string): boolean {
  const slug = String(id ?? "").trim().toLowerCase();
  if (!slug) return false;
  if (REASONING_PATTERN.test(slug)) return true;
  if (NON_REASONING_PATTERN.test(slug)) return REASONING_SUFFIX_PATTERN.test(slug);
  return false;
}

function isValidSlug(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(id);
}

/**
 * Normalize a gateway base URL for the chosen wire protocol.
 *
 * - `anthropic-messages` talks to `<base>/v1/messages`, so a trailing `/v1`
 *   (or several) and every trailing slash are stripped.
 * - `openai-completions` talks to `<base>/v1/chat/completions`, so a trailing
 *   slash is trimmed and exactly one `/v1` is ensured.
 */
export function normalizeBaseUrl(url: string, api: AgxApi): string {
  let base = String(url ?? "").trim();
  if (!base) return "";
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(base)) base = `http://${base}`;
  base = base.replace(/\/+$/, "");
  if (api === "anthropic-messages") {
    // Strip one or more trailing /v1 segments (but never the host itself).
    base = base.replace(/(?:\/v1)+$/i, "").replace(/\/+$/, "");
    return base;
  }
  // Keep a URL whose path already carries a version segment (…/v1 or …/v2/beta);
  // otherwise append /v1 so the OpenAI endpoint resolves to <base>/v1/chat/completions.
  if (/\/v\d+[A-Za-z0-9]*$/i.test(base))
    return base.replace(/(?:\/v1)+$/i, "/v1");
  return `${base}/v1`;
}

/** URL that lists the gateway catalog as an OpenAI-shaped `{ data: [...] }` payload. */
export function buildModelsUrl(baseUrl: string): string {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (/\/v1\/models$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/models`;
  return `${base}/v1/models`;
}

export function buildHealthUrl(baseUrl: string): string {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "").replace(/(?:\/v1)+$/i, "");
  return `${base}/health`;
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Strip a `models/` prefix used by Gemini responses and any `agx/` provider prefix. */
function cleanModelId(raw: string): string {
  let id = raw.trim().replace(/^models\//i, "").replace(/^agx\//i, "");
  return id.trim();
}

function toModelDef(id: string, display: string, reasoning: boolean, record: Record<string, unknown>): PiModelDef {
  const name = display || id;
  return {
    id,
    name,
    reasoning,
    input: ["text"],
    cost: { ...FREE_COST },
    contextWindow: num(record.context_window ?? record.input_token_limit ?? record.contextWindow, DEFAULT_CONTEXT_WINDOW),
    maxTokens: num(record.max_tokens ?? record.output_token_limit ?? record.maxTokens, DEFAULT_MAX_TOKENS),
  };
}

/**
 * Map an OpenAI/Unified (`{ data: [...] }`) or Gemini (`{ models: [...] }`)
 * model listing into Pi chat model definitions. Handles the agx unified payload
 * that carries both keys, de-duplicates by model id, and keeps the richer entry
 * when the same slug appears twice.
 */
export function mapGatewayModelsToPi(payload: unknown): PiModelDef[] {
  const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const raw: unknown[] = [];
  if (Array.isArray(body.data)) raw.push(...body.data);
  if (Array.isArray(body.models)) raw.push(...body.models);
  if (Array.isArray(payload)) raw.push(...payload);

  const byId = new Map<string, PiModelDef>();
  for (const entry of raw) {
    let record: Record<string, unknown>;
    let idRaw: string;
    if (typeof entry === "string") {
      record = {};
      idRaw = entry;
    } else if (entry && typeof entry === "object") {
      record = entry as Record<string, unknown>;
      // Gemini uses `name` (models/xxx); Unified/OpenAI entries use `id`.
      idRaw = str(record.id) || str(record.baseModelId) || str(record.model) || str(record.name);
    } else {
      continue;
    }
    const id = cleanModelId(idRaw);
    if (!id || !isValidSlug(id)) continue;
    const display = str(record.display_name) || str(record.displayName) || str(record.description).split(/[.\n]/)[0]!.trim();
    const reasoningHint = record.reasoning ?? record.supports_reasoning ?? record.thinking;
    const reasoning = typeof reasoningHint === "boolean" ? reasoningHint : inferReasoning(id);
    const def = toModelDef(id, display && display.length <= 64 ? display : id, reasoning, record);
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, def);
      continue;
    }
    // Prefer the entry carrying real metadata over a bare slug.
    if (existing.name === id && def.name !== id) byId.set(id, def);
  }
  return [...byId.values()];
}

export const FETCH_TIMEOUT_MS = 4000;

function combineSignals(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export class GatewayHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
  }
}

function authHeaders(apiKey: string): Record<string, string> {
  const key = String(apiKey ?? "").trim();
  return key ? { Authorization: `Bearer ${key}`, "x-api-key": key } : {};
}

/** Strip secrets from an error message before it reaches a log line or the UI. */
export function redactSecrets(text: string, ...secrets: Array<string | undefined>): string {
  let out = String(text ?? "");
  for (const secret of secrets) {
    const value = String(secret ?? "").trim();
    if (value.length >= 4) out = out.split(value).join(maskSecret(value));
  }
  return out.replace(/\b(AQ\.[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/g, (m) => maskSecret(m));
}

/** Fetch and map the gateway catalog. Throws on network, HTTP or shape errors. */
export async function fetchLiveModels(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<PiModelDef[]> {
  const url = buildModelsUrl(baseUrl);
  const { signal: requestSignal, cancel } = combineSignals(FETCH_TIMEOUT_MS, signal);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...authHeaders(apiKey) },
      signal: requestSignal,
    });
    if (!response.ok) {
      throw new GatewayHttpError(`GET ${url} failed with HTTP ${response.status}`, response.status);
    }
    const payload: unknown = await response.json();
    const models = mapGatewayModelsToPi(payload);
    if (models.length === 0) throw new Error(`GET ${url} returned no models`);
    return models;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message, apiKey));
  } finally {
    cancel();
  }
}

/**
 * Probe the gateway: `/v1/models` decides health. If the catalog endpoint is
 * unavailable but `/health` answers, the endpoint is still reported healthy so
 * Pi can fall back to the default models instead of failing outright.
 */
export async function checkGatewayHealth(
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; models: PiModelDef[]; error?: string }> {
  try {
    const models = await fetchLiveModels(baseUrl, apiKey, signal);
    return { ok: true, models };
  } catch (err) {
    const primaryError = err instanceof Error ? err.message : String(err);
    try {
      const { signal: requestSignal, cancel } = combineSignals(FETCH_TIMEOUT_MS, signal);
      try {
        const response = await fetch(buildHealthUrl(baseUrl), { method: "GET", headers: authHeaders(apiKey), signal: requestSignal });
        if (response.ok) return { ok: true, models: [] };
      } finally {
        cancel();
      }
    } catch {
      // health endpoint unreachable too: report the original failure
    }
    return { ok: false, models: [], error: redactSecrets(primaryError, apiKey) };
  }
}

export interface LocalGatewayState {
  running: boolean;
  baseUrl: string;
  apiKey: string;
  models: PiModelDef[];
  error?: string;
}

function localBaseUrl(cfg: PiAgxConfig, port?: number): string {
  return `http://127.0.0.1:${port ?? cfg.port ?? DEFAULT_PORT}`;
}

/**
 * Make sure the local agx gateway is reachable, starting it when needed.
 *
 * - No cookie: nothing to serve, so this returns `running: false` immediately.
 * - Gateway already healthy: reuse it without spawning anything.
 * - Otherwise `agx gateway start --daemon --port <port>` and poll until healthy
 *   (up to `pollMs`, default 5s) or the process exits.
 */
export async function ensureLocalGateway(
  cfg: PiAgxConfig,
  opts: { pollMs?: number; signal?: AbortSignal } = {},
): Promise<LocalGatewayState> {
  const port = cfg.port || DEFAULT_PORT;
  const baseUrl = localBaseUrl(cfg, port);
  if (!hasLocalCookie(getAgxHomeDir())) {
    return { running: false, baseUrl, apiKey: "", models: [], error: "Not logged in. Run /agx login." };
  }
  const local = readLocalGatewayConfig();
  const apiKey = local?.apiKey ?? "";
  const healthy = await checkGatewayHealth(baseUrl, apiKey, opts.signal);
  if (healthy.ok && healthy.models.length > 0) {
    return { running: true, baseUrl, apiKey, models: healthy.models };
  }
  const started = await runAgx(["gateway", "start", "--daemon", "--port", String(port)], {
    timeoutMs: 30000,
    env: { AGX_HOME: getAgxHomeDir() },
  });
  if (started.code !== 0) {
    const detail = redactSecrets((started.stderr || started.stdout).trim().split(/\r?\n/).slice(-3).join(" "), apiKey);
    return { running: false, baseUrl, apiKey, models: [], error: `agx gateway start failed${detail ? `: ${detail}` : ""}` };
  }

  // The gateway may have regenerated its key/config on first start.
  const refreshed = readLocalGatewayConfig();
  const effectiveKey = refreshed?.apiKey || apiKey;
  const deadline = Date.now() + (opts.pollMs ?? 5000);
  let lastError = "gateway did not become healthy in time";
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) return { running: false, baseUrl, apiKey: effectiveKey, models: [], error: "aborted" };
    const health = await checkGatewayHealth(baseUrl, effectiveKey, opts.signal);
    if (health.ok && health.models.length > 0) {
      return { running: true, baseUrl, apiKey: effectiveKey, models: health.models };
    }
    if (health.error) lastError = health.error;
    await sleep(250, opts.signal);
  }
  return { running: false, baseUrl, apiKey: effectiveKey, models: [], error: lastError };
}

/** Stop the background gateway. Returns the agx exit code. */
export async function stopLocalGateway(): Promise<{ code: number; output: string }> {
  const result = await runAgx(["gateway", "stop"], { timeoutMs: 20000, env: { AGX_HOME: getAgxHomeDir() } });
  return { code: result.code, output: (result.stdout || result.stderr).trim() };
}

/** Start the gateway without waiting for health (used by `/agx start` and the CLI). */
export async function startLocalGateway(port: number): Promise<{ code: number; output: string }> {
  const result = await runAgx(["gateway", "start", "--daemon", "--port", String(port)], {
    timeoutMs: 30000,
    env: { AGX_HOME: getAgxHomeDir() },
  });
  return { code: result.code, output: (result.stdout || result.stderr).trim() };
}

export interface ResolvedEndpoint {
  mode: "local" | "remote";
  baseUrl: string;
  apiKey: string;
  api: AgxApi;
}

/** Resolve the active endpoint (URL, key, protocol) from the pi-agx config. */
export function resolveEndpoint(cfg: PiAgxConfig): ResolvedEndpoint {
  if (cfg.mode === "remote" && cfg.remoteUrl) {
    return {
      mode: "remote",
      baseUrl: normalizeBaseUrl(cfg.remoteUrl, cfg.api),
      apiKey: cfg.remoteApiKey ?? "",
      api: cfg.api,
    };
  }
  const local = readLocalGatewayConfig();
  return {
    mode: "local",
    baseUrl: normalizeBaseUrl(localBaseUrl(cfg, cfg.port), cfg.api),
    apiKey: local?.apiKey ?? "",
    api: cfg.api,
  };
}
