import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildHealthUrl,
  buildModelsUrl,
  checkGatewayHealth,
  DEFAULT_FALLBACK_MODELS,
  ensureLocalGateway,
  fetchLiveModels,
  inferReasoning,
  mapGatewayModelsToPi,
  normalizeBaseUrl,
  redactSecrets,
  resolveEndpoint,
} from "../src/gateway.ts";
import piAgxExtension, { NOT_LOGGED_IN_KEY, registerAgxProvider } from "../src/index.ts";
import {
  detectPython,
  getAgxHomeDir,
  getAgxPyzPath,
  getPackageRoot,
  getPiAgxConfigPath,
  hasLocalCookie,
  loadPiAgxConfig,
  maskSecret,
  normalizeConfig,
  PI_AGX_VERSION,
  readLocalGatewayConfig,
  resetPythonCache,
  runAgx,
  savePiAgxConfig,
} from "../src/runtime.ts";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(testDir, "..");
const originalEnv = { ...process.env };

// Subtests of one describe() run concurrently, so a helper that each test calls
// itself cannot set shared env vars. The suites that need an isolated HOME use
// these module-level hooks instead (run once per suite, not per subtest).
let homeCtx: { home: string; agxHome: string } | undefined;

beforeEach(() => {
  if (homeCtx) return;
  const home = mkdtempSync(path.join(os.tmpdir(), "pi-agx-test-"));
  const agxHome = path.join(home, ".config", "agx");
  mkdirSync(agxHome, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.AGX_HOME = agxHome;
  homeCtx = { home, agxHome };
  resetPythonCache();
});

after(() => {
  if (!homeCtx) return;
  rmSync(homeCtx.home, { recursive: true, force: true });
  homeCtx = undefined;
  process.env = { ...originalEnv };
  resetPythonCache();
});

/** Create a throwaway directory for tests that pass explicit paths. */
function freshHome(): string {
  return mkdtempSync(path.join(os.tmpdir(), "pi-agx-fresh-"));
}

/** The isolated, suite-stable home created by the module-level hooks above. */
function testHome(): { home: string; agxHome: string } {
  if (!homeCtx) throw new Error("home context is not initialised");
  return homeCtx;
}

/** Start a real HTTP server used as a stand-in for the agx gateway. */
async function startMockGateway(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{
  url: string;
  requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: "http://127.0.0.1:" + port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

/** Run a Node script (or the CLI) and collect output. */
function runNode(args: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: packageRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

describe("normalizeBaseUrl", () => {
  it("strips a trailing /v1 and trailing slashes for Anthropic Messages", () => {
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080", "anthropic-messages"), "http://127.0.0.1:18080");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/", "anthropic-messages"), "http://127.0.0.1:18080");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/v1", "anthropic-messages"), "http://127.0.0.1:18080");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/v1/", "anthropic-messages"), "http://127.0.0.1:18080");
    assert.equal(normalizeBaseUrl("https://gw.example.com/api/v1//", "anthropic-messages"), "https://gw.example.com/api");
  });

  it("ensures exactly one trailing /v1 for OpenAI Completions", () => {
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080", "openai-completions"), "http://127.0.0.1:18080/v1");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/", "openai-completions"), "http://127.0.0.1:18080/v1");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/v1", "openai-completions"), "http://127.0.0.1:18080/v1");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/v1/", "openai-completions"), "http://127.0.0.1:18080/v1");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:18080/v1/v1", "openai-completions"), "http://127.0.0.1:18080/v1");
  });

  it("adds a scheme to bare hosts and leaves empty input empty", () => {
    assert.equal(normalizeBaseUrl("127.0.0.1:8080", "openai-completions"), "http://127.0.0.1:8080/v1");
    assert.equal(normalizeBaseUrl("  ", "anthropic-messages"), "");
  });
});

describe("buildModelsUrl / buildHealthUrl", () => {
  it("never doubles /v1", () => {
    assert.equal(buildModelsUrl("http://127.0.0.1:18080"), "http://127.0.0.1:18080/v1/models");
    assert.equal(buildModelsUrl("http://127.0.0.1:18080/"), "http://127.0.0.1:18080/v1/models");
    assert.equal(buildModelsUrl("http://127.0.0.1:18080/v1"), "http://127.0.0.1:18080/v1/models");
    assert.equal(buildModelsUrl("http://127.0.0.1:18080/v1/"), "http://127.0.0.1:18080/v1/models");
    assert.equal(buildModelsUrl("http://127.0.0.1:18080/v1/models"), "http://127.0.0.1:18080/v1/models");
    assert.equal(buildModelsUrl(normalizeBaseUrl("http://h:1/v1", "openai-completions")), "http://h:1/v1/models");
    assert.equal(buildModelsUrl(normalizeBaseUrl("http://h:1/v1", "anthropic-messages")), "http://h:1/v1/models");
  });

  it("derives the health URL from either protocol base", () => {
    assert.equal(buildHealthUrl("http://h:1"), "http://h:1/health");
    assert.equal(buildHealthUrl("http://h:1/v1"), "http://h:1/health");
  });
});

describe("inferReasoning", () => {
  it("marks reasoning tiers but not fast tiers", () => {
    assert.equal(inferReasoning("gemini-4-neon"), true);
    assert.equal(inferReasoning("gemini-4-carbon"), true);
    assert.equal(inferReasoning("gemini-4-carbon-max"), true);
    assert.equal(inferReasoning("gemini-4-neon-xhigh"), true);
    assert.equal(inferReasoning("gemini-ultra"), true);
    assert.equal(inferReasoning("gemini-4-hydrogen"), false);
    assert.equal(inferReasoning("gemini-2.5-flash"), false);
  });

  it("lets a reasoning suffix win over a fast family name", () => {
    assert.equal(inferReasoning("gemini-2.5-flash-thinking"), true);
  });
});

describe("mapGatewayModelsToPi", () => {
  it("maps an OpenAI-style { data: [...] } payload", () => {
    const models = mapGatewayModelsToPi({
      object: "list",
      data: [
        { id: "gemini-4-carbon", display_name: "Gemini 4 Carbon", context_window: 1000000, max_tokens: 65536 },
        { id: "gemini-4-hydrogen" },
      ],
    });
    assert.deepEqual(models.map((m) => m.id), ["gemini-4-carbon", "gemini-4-hydrogen"]);
    assert.equal(models[0].name, "Gemini 4 Carbon");
    assert.equal(models[0].reasoning, true);
    assert.equal(models[1].reasoning, false);
    assert.equal(models[0].contextWindow, 1000000);
    assert.equal(models[0].maxTokens, 65536);
    assert.deepEqual(models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(models[0].input, ["text"]);
  });

  it("maps a Gemini-style { models: [...] } payload and strips the models/ prefix", () => {
    const models = mapGatewayModelsToPi({
      models: [
        { name: "models/gemini-4-neon", displayName: "Gemini 4 Neon", context_window: 1048576, max_tokens: 65536 },
        { name: "models/gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen" },
      ],
    });
    assert.deepEqual(models.map((m) => m.id), ["gemini-4-neon", "gemini-4-hydrogen"]);
    assert.equal(models[0].name, "Gemini 4 Neon");
    assert.equal(models[0].reasoning, true);
    assert.equal(models[0].contextWindow, 1048576);
    assert.equal(models[0].maxTokens, 65536);
    assert.equal(models[1].reasoning, false);
  });

  it("de-duplicates by id across both keys and keeps the richer entry", () => {
    const models = mapGatewayModelsToPi({
      data: [{ id: "gemini-4-carbon", display_name: "Gemini 4 Carbon (High / Ultra)" }, { id: "gemini-4-carbon" }],
      models: [{ name: "models/gemini-4-carbon" }],
    });
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "gemini-4-carbon");
    assert.equal(models[0].name, "Gemini 4 Carbon (High / Ultra)");
  });

  it("preserves gemini-4-* slugs and marks reasoning tiers", () => {
    const models = mapGatewayModelsToPi({
      data: [
        { id: "gemini-4-carbon-max" },
        { id: "gemini-4-neon-xhigh" },
        { id: "gemini-4-neon" },
        { id: "gemini-4-hydrogen" },
        { id: "gemini-auto" },
      ],
    });
    assert.deepEqual(models.map((m) => m.id), ["gemini-4-carbon-max", "gemini-4-neon-xhigh", "gemini-4-neon", "gemini-4-hydrogen", "gemini-auto"]);
    assert.deepEqual(models.map((m) => m.reasoning), [true, true, true, false, false]);
  });

  it("honours explicit reasoning flags and drops malformed entries", () => {
    const models = mapGatewayModelsToPi({
      data: [{ id: "custom-model", reasoning: true }, { id: "gemini-4-hydrogen", reasoning: true }, { id: "" }, { nope: 1 }, "plain-slug"],
    });
    assert.deepEqual(models.map((m) => [m.id, m.reasoning]), [["custom-model", true], ["gemini-4-hydrogen", true], ["plain-slug", false]]);
  });

  it("returns an empty list for empty or invalid payloads", () => {
    assert.deepEqual(mapGatewayModelsToPi({}), []);
    assert.deepEqual(mapGatewayModelsToPi(null), []);
    assert.deepEqual(mapGatewayModelsToPi({ data: [] }), []);
  });
});

describe("fetchLiveModels / checkGatewayHealth", () => {
  it("sends both auth headers and maps the live catalog", async () => {
    const server = await startMockGateway((req, res) => {
      if (req.url === "/v1/models") {
        sendJson(res, 200, { object: "list", data: [{ id: "gemini-4-neon" }, { id: "gemini-4-hydrogen" }] });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });
    try {
      const models = await fetchLiveModels(server.url, "AQ.test-key-123456");
      assert.deepEqual(models.map((m) => m.id), ["gemini-4-neon", "gemini-4-hydrogen"]);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].url, "/v1/models");
      assert.equal(server.requests[0].headers.authorization, "Bearer AQ.test-key-123456");
      assert.equal(server.requests[0].headers["x-api-key"], "AQ.test-key-123456");
    } finally {
      await server.close();
    }
  });

  it("works with a base URL that already ends in /v1", async () => {
    const server = await startMockGateway((req, res) => {
      if (req.url === "/v1/models") sendJson(res, 200, { data: [{ id: "gemini-4-carbon" }] });
      else sendJson(res, 404, {});
    });
    try {
      const models = await fetchLiveModels(server.url + "/v1", "k-12345678");
      assert.deepEqual(models.map((m) => m.id), ["gemini-4-carbon"]);
    } finally {
      await server.close();
    }
  });

  it("throws on an HTTP error status without leaking the API key", async () => {
    const server = await startMockGateway((_req, res) => sendJson(res, 401, { error: "bad key" }));
    try {
      await assert.rejects(fetchLiveModels(server.url, "super-secret-key-9999"), (err: Error) => {
        assert.match(err.message, /HTTP 401/);
        assert.ok(!err.message.includes("super-secret-key-9999"));
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("reports healthy with live models when /v1/models works", async () => {
    const server = await startMockGateway((req, res) => {
      if (req.url === "/v1/models") sendJson(res, 200, { data: [{ id: "gemini-4-carbon" }] });
      else sendJson(res, 404, {});
    });
    try {
      const health = await checkGatewayHealth(server.url, "key-12345678");
      assert.equal(health.ok, true);
      assert.deepEqual(health.models.map((m) => m.id), ["gemini-4-carbon"]);
      assert.equal(health.error, undefined);
    } finally {
      await server.close();
    }
  });

  it("falls back to /health when the catalog endpoint fails", async () => {
    const server = await startMockGateway((req, res) => {
      if (req.url === "/health") sendJson(res, 200, { status: "ok" });
      else sendJson(res, 500, { error: "boom" });
    });
    try {
      const health = await checkGatewayHealth(server.url, "key-12345678");
      assert.equal(health.ok, true);
      assert.deepEqual(health.models, []);
    } finally {
      await server.close();
    }
  });

  it("reports unhealthy with an error when nothing answers", async () => {
    const server = await startMockGateway((_req, res) => sendJson(res, 503, {}));
    const url = server.url;
    await server.close();
    const health = await checkGatewayHealth(url, "key-12345678");
    assert.equal(health.ok, false);
    assert.deepEqual(health.models, []);
    assert.ok(health.error && health.error.length > 0);
  });
});

describe("runtime paths and config", () => {
  it("resolves the package root and the bundled agx.pyz", () => {
    assert.equal(getPackageRoot(), packageRoot);
    assert.equal(getAgxPyzPath(), path.join(packageRoot, "vendor", "agx.pyz"));
    assert.equal(statSync(getAgxPyzPath()).isFile(), true);
  });

  it("derives the agx home from AGX_HOME or XDG_CONFIG_HOME", () => {
    // Pure function of the current environment; no files are touched.
    const saved = { AGX_HOME: process.env.AGX_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    try {
      process.env.AGX_HOME = path.join(os.tmpdir(), "agx-explicit");
      assert.equal(getAgxHomeDir(), path.resolve(path.join(os.tmpdir(), "agx-explicit")));
      delete process.env.AGX_HOME;
      process.env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "agx-xdg");
      assert.equal(getAgxHomeDir(), path.join(os.tmpdir(), "agx-xdg", "agx"));
      delete process.env.XDG_CONFIG_HOME;
      assert.equal(getAgxHomeDir(), path.join(os.homedir(), ".config", "agx"));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("points the Pi config at ~/.pi/agent/agx.json", () => {
    // A pure path computation, so it holds for any isolated or real home.
    assert.equal(getPiAgxConfigPath(), path.join(os.homedir(), ".pi", "agent", "agx.json"));
  });

  it("round-trips the config with 0600 permissions", () => {
    const home = freshHome();
    try {
      const cfg = {
        ...normalizeConfig(null),
        mode: "remote" as const,
        remoteUrl: "https://gw.example.com",
        remoteApiKey: "k-123456789",
        api: "openai-completions" as const,
        port: 19000,
      };
      const explicitPath = path.join(home, '.pi', 'agent', 'agx.json');
      const file = savePiAgxConfig(cfg, explicitPath);
      assert.equal(file, path.join(home, ".pi", "agent", "agx.json"));
      assert.deepEqual(loadPiAgxConfig(file), cfg);
      if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to defaults for a missing or corrupt config", () => {
    const home = freshHome();
    try {
      const file = path.join(home, "agx.json");
      const defaults = loadPiAgxConfig(file);
      assert.equal(defaults.mode, "local");
      assert.equal(defaults.api, "anthropic-messages");
      assert.equal(defaults.autoStart, true);
      assert.equal(defaults.port, 18080);
      assert.equal(defaults.browser, "");
      writeFileSync(file, "{ not json");
      assert.deepEqual(loadPiAgxConfig(file), defaults);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("validates fields through normalizeConfig", () => {
    const cfg = normalizeConfig({ mode: "weird", api: "nope", port: 999999, autoStart: "yes", remoteUrl: "  https://x  " });
    assert.equal(cfg.mode, "local");
    assert.equal(cfg.api, "anthropic-messages");
    assert.equal(cfg.port, 18080);
    assert.equal(cfg.autoStart, true);
    assert.equal(cfg.remoteUrl, "https://x");
  });
});

describe("local agx state", () => {
  it("reports cookie presence and reads the gateway config", () => {
    const ctx = testHome();
    writeFileSync(path.join(ctx.agxHome, "cookie.txt"), "SID=abc\n");
    assert.equal(hasLocalCookie(ctx.agxHome), true);
    writeFileSync(path.join(ctx.agxHome, "cookie.txt"), "   \n");
    assert.equal(hasLocalCookie(ctx.agxHome), false);

    assert.equal(readLocalGatewayConfig(ctx.agxHome), null);
    writeFileSync(
      path.join(ctx.agxHome, "gateway_config.json"),
      JSON.stringify({ host: "0.0.0.0", port: 18081, keys: [{ key: "AQ.disabledkey", enabled: false }, { key: "AQ.enabledkey", enabled: true }] }),
    );
    assert.deepEqual(readLocalGatewayConfig(ctx.agxHome), { port: 18081, apiKey: "AQ.enabledkey", host: "127.0.0.1" });

    writeFileSync(path.join(ctx.agxHome, "gateway_config.json"), "not json");
    assert.equal(readLocalGatewayConfig(ctx.agxHome), null);
  });

  it("returns not-running when no cookie is stored", async () => {
    const ctx = testHome();
    rmSync(path.join(ctx.agxHome, "cookie.txt"), { force: true });
    const state = await ensureLocalGateway(normalizeConfig({ port: 18099 }));
    assert.equal(state.running, false);
    assert.match(state.error ?? "", /not logged in/i);
    assert.equal(state.baseUrl, "http://127.0.0.1:18099");
  });
});

describe("resolveEndpoint", () => {
  it("resolves local endpoints from the gateway config", () => {
    const ctx = testHome();
    writeFileSync(path.join(ctx.agxHome, "gateway_config.json"), JSON.stringify({ port: 18080, keys: [{ key: "AQ.localkey", enabled: true }] }));
    const endpoint = resolveEndpoint(normalizeConfig({ mode: "local", api: "openai-completions", port: 18080 }));
    assert.deepEqual(endpoint, { mode: "local", baseUrl: "http://127.0.0.1:18080/v1", apiKey: "AQ.localkey", api: "openai-completions" });
  });

  it("resolves and normalizes remote endpoints", () => {
    const anthropic = resolveEndpoint(normalizeConfig({ mode: "remote", remoteUrl: "https://gw.example.com/v1/", remoteApiKey: "k-12345678", api: "anthropic-messages" }));
    assert.deepEqual(anthropic, { mode: "remote", baseUrl: "https://gw.example.com", apiKey: "k-12345678", api: "anthropic-messages" });
    const openai = resolveEndpoint(normalizeConfig({ mode: "remote", remoteUrl: "https://gw.example.com", remoteApiKey: "k-12345678", api: "openai-completions" }));
    assert.equal(openai.baseUrl, "https://gw.example.com/v1");
  });
});

describe("secrets", () => {
  it("masks API keys as prefix...suffix", () => {
    assert.equal(maskSecret("agx_abcdefghijklmnop"), "agx_...mnop");
    assert.equal(maskSecret("short"), "*****");
    assert.equal(maskSecret(""), "(none)");
    assert.equal(maskSecret(undefined), "(none)");
  });

  it("redacts known secrets and key-shaped strings", () => {
    const text = redactSecrets("key=abcdefgh12345 and AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ1234", "abcdefgh12345");
    assert.ok(!text.includes("abcdefgh12345"));
    assert.ok(!text.includes("AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ1234"));
  });
});

describe("python + bundled agx", () => {
  it("detectPython finds a Python 3 interpreter", async () => {
    const python = await detectPython();
    if (!python) {
      console.warn("skipping: no Python 3 found on this machine");
      return;
    }
    assert.equal(typeof python.command, "string");
    assert.ok(Array.isArray(python.prefixArgs));
    assert.match(python.version, /^\d+\.\d+/);
    assert.equal(Number(python.version.split(".")[0]), 3);
  });

  it("runAgx(['--help']) executes the bundled vendor/agx.pyz", async () => {
    const result = await runAgx(["--help"], { timeoutMs: 60000 });
    if (result.code === 127 && /Python 3 was not found/.test(result.stderr)) {
      console.warn("skipping: no Python 3 found on this machine");
      return;
    }
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /usage: agx/);
  });

  it("runAgx reports failures through the exit code instead of throwing", async () => {
    const result = await runAgx(["--definitely-not-a-flag"], { timeoutMs: 60000 });
    assert.notEqual(result.code, 0);
    assert.equal(typeof result.stdout, "string");
    assert.equal(typeof result.stderr, "string");
  });
});

describe("registerAgxProvider", () => {
  it("registers the agx provider with name, baseUrl, api and models", () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const pi = { registerProvider: (name: string, config: Record<string, unknown>) => calls.push([name, config]) };
    // A never-initialised gateway yields no key, so the placeholder must be used.
    const cfg = normalizeConfig({ port: 18080, api: "anthropic-messages" });
    registerAgxProvider(pi, cfg, DEFAULT_FALLBACK_MODELS, { mode: "local", baseUrl: "http://127.0.0.1:18080", apiKey: "", api: "anthropic-messages" });
    assert.equal(calls.length, 1);
    const [name, config] = calls[0];
    assert.equal(name, "agx");
    assert.equal(config.name, "AGX (Gemini Web)");
    assert.equal(config.baseUrl, "http://127.0.0.1:18080");
    assert.equal(config.api, "anthropic-messages");
    assert.equal(config.apiKey, NOT_LOGGED_IN_KEY);
    assert.deepEqual((config.models as Array<{ id: string }>).map((m) => m.id), ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
    assert.equal(typeof config.refreshModels, "function");
  });

  it("normalizes the OpenAI base URL and keeps a real key", () => {
    const calls: Array<Record<string, unknown>> = [];
    const cfg = normalizeConfig({ mode: "remote", remoteUrl: "https://gw.example.com", remoteApiKey: "k-12345678", api: "openai-completions" });
    registerAgxProvider({ registerProvider: (_n: string, c: Record<string, unknown>) => calls.push(c) }, cfg, DEFAULT_FALLBACK_MODELS, resolveEndpoint(cfg));
    assert.equal(calls[0].baseUrl, "https://gw.example.com/v1");
    assert.equal(calls[0].api, "openai-completions");
    assert.equal(calls[0].apiKey, "k-12345678");
  });
});

describe("fallback models", () => {
  it("matches the documented defaults", () => {
    assert.deepEqual(DEFAULT_FALLBACK_MODELS.map((m) => m.id), ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
    for (const model of DEFAULT_FALLBACK_MODELS) {
      assert.equal(model.contextWindow, 1000000);
      assert.equal(model.maxTokens, 65536);
      assert.deepEqual(model.input, ["text"]);
      assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    assert.deepEqual(DEFAULT_FALLBACK_MODELS.map((m) => m.reasoning), [true, true, false]);
  });
});

describe("Pi extension", () => {
  let ctx: { home: string; agxHome: string };
  before(() => {
    ctx = testHome();
  });

  it("registers the agx provider and /agx command on load", () => {
    const providers: Array<[string, Record<string, unknown>]> = [];
    const commands: Array<[string, { description?: string; handler: unknown }]> = [];
    const events: Array<[string, unknown]> = [];
    const pi = {
      registerProvider: (name: string, config: Record<string, unknown>) => providers.push([name, config]),
      registerCommand: (name: string, options: { description?: string; handler: unknown }) => commands.push([name, options]),
      on: (event: string, handler: unknown) => events.push([event, handler]),
    };
    const result = piAgxExtension(pi as never);
    // The factory must stay synchronous so Pi startup is never awaited on network work.
    assert.equal(result, undefined);
    assert.equal(providers.length, 1);
    assert.equal(providers[0][0], "agx");
    assert.equal(providers[0][1].name, "AGX (Gemini Web)");
    assert.equal(commands.length, 1);
    assert.equal(commands[0][0], "agx");
    assert.equal(typeof commands[0][1].handler, "function");
    assert.ok(events.some(([event]) => event === "session_start"));
  });

  it("falls back to default models when the gateway is unreachable", async () => {
    const providers: Array<Record<string, unknown>> = [];
    const commands: Array<{ handler: (args: string, ctx: unknown) => Promise<void> }> = [];
    const events: Array<[string, (event: unknown, ctx: unknown) => Promise<void>]> = [];
    const pi = {
      registerProvider: (_name: string, config: Record<string, unknown>) => providers.push(config),
      registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.push(options),
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => events.push([event, handler]),
    };
    piAgxExtension(pi as never);
    const savedFile = savePiAgxConfig(normalizeConfig({ mode: "remote", remoteUrl: "http://127.0.0.1:9", api: "anthropic-messages" }));
    const notes: string[] = [];
    const uiCtx = { hasUI: true, ui: { notify: (message: string) => notes.push(message) } };
    const started = Date.now();
    await events.find(([event]) => event === "session_start")[1]({}, uiCtx);
    assert.ok(Date.now() - started < 10000, "startup work must be bounded");
    const last = providers.at(-1);
    assert.deepEqual((last.models as Array<{ id: string }>).map((m) => m.id), ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);

    await commands[0].handler("status", uiCtx);
    const report = notes.join("\n");
    assert.match(report, new RegExp(`^pi-agx ${PI_AGX_VERSION.replace(/\./g, "\\.")}`, "m"));
    assert.match(report, /mode: remote/);
    assert.match(report, /baseUrl: http:\/\/127\.0\.0\.1:9/);
    assert.match(report, /api: anthropic-messages/);
    assert.match(report, /models: 3/);

    // A headless run (pi -p) reports hasUI=false and drops ctx.ui.notify, so the
    // command must fall back to printing instead of swallowing its report.
    notes.length = 0;
    const headlessLogs: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (message?: unknown) => headlessLogs.push(String(message));
    console.error = (message?: unknown) => headlessLogs.push(String(message));
    try {
      await commands[0].handler("status", { hasUI: false, ui: { notify: (message: string) => notes.push(message) } });
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    assert.equal(notes.length, 0, "headless notifications are not rendered by Pi");
    assert.match(headlessLogs.join("\n"), new RegExp(`^pi-agx ${PI_AGX_VERSION.replace(/\./g, "\\.")}`, "m"));

    // Restore local defaults so later suites do not inherit this remote gateway.
    savePiAgxConfig(normalizeConfig(null), savedFile);
  });
});

describe("bin/pi-agx.mjs", () => {
  let cliCtx: { home: string; agxHome: string };
  before(() => {
    cliCtx = testHome();
  });

  it("--help prints usage and exits 0", async () => {
    const result = await runNode([path.join(packageRoot, "bin", "pi-agx.mjs"), "--help"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
    assert.match(result.stdout, /pi-agx doctor/);
    assert.match(result.stdout, /pi-agx setup/);
    assert.match(result.stdout, /pi-agx agx <args\.\.\.>/);
  });

  it("help subcommand behaves like --help", async () => {
    const result = await runNode([path.join(packageRoot, "bin", "pi-agx.mjs"), "help"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /pi-agx login/);
  });

  it("doctor runs every check and exits 0 when requirements are met", async () => {
    const result = await runNode([path.join(packageRoot, "bin", "pi-agx.mjs"), "doctor"], {
      HOME: cliCtx.home,
      USERPROFILE: cliCtx.home,
      XDG_CONFIG_HOME: path.join(cliCtx.home, ".config"),
      AGX_HOME: cliCtx.agxHome,
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.stderr.trim(), "");
    const labels = ["Node.js", "Python 3", "Pi CLI", "agx runtime", "Gemini login", "Local gateway", "Config"];
    if (process.platform !== "win32") labels.push("curl");
    for (const label of labels) {
      assert.ok(result.stdout.includes(label), "missing doctor check: " + label);
    }
    assert.match(result.stdout, /^\[(ok|warn|fail)\]\s+Node\.js/m);
    assert.match(result.stdout, /All required checks passed\./);
  });

  it("rejects unknown commands with a non-zero exit", async () => {
    const result = await runNode([path.join(packageRoot, "bin", "pi-agx.mjs"), "bogus"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown command/);
  });

  it("runs from a node_modules tree, where Node will not strip TypeScript", async () => {
    // `npx pi-agx` and `pi install npm:pi-agx` both put the package under
    // node_modules, so the CLI must not depend on native .ts loading there.
    const root = mkdtempSync(path.join(os.tmpdir(), "pi-agx-nm-"));
    const pkg = path.join(root, "node_modules", "pi-agx");
    try {
      mkdirSync(path.join(root, "node_modules"), { recursive: true });
      cpSync(packageRoot, pkg, {
        recursive: true,
        filter: (source) => !/node_modules$|^\.git$/.test(path.basename(source)),
      });
      const result = await runNode([path.join(pkg, "bin", "pi-agx.mjs"), "--version"], { HOME: cliCtx.home });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(result.stdout.trim(), PI_AGX_VERSION);
      assert.equal(result.stderr.trim(), "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes remote and local configuration without printing the raw key", async () => {
    const cli = path.join(packageRoot, "bin", "pi-agx.mjs");
    const env = { HOME: cliCtx.home, USERPROFILE: cliCtx.home };
    const remote = await runNode([cli, "remote", "https://gw.example.com", "k-12345678"], env);
    assert.equal(remote.code, 0, remote.stderr);
    assert.ok(!remote.stdout.includes("k-12345678"), "raw API key must never be printed");
    const saved = JSON.parse(readFileSync(path.join(cliCtx.home, ".pi", "agent", "agx.json"), "utf8"));
    assert.equal(saved.mode, "remote");
    assert.equal(saved.remoteUrl, "https://gw.example.com");

    const local = await runNode([cli, "local"], env);
    assert.equal(local.code, 0, local.stderr);
    assert.equal(JSON.parse(readFileSync(path.join(cliCtx.home, ".pi", "agent", "agx.json"), "utf8")).mode, "local");
  });
});