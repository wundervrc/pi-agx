#!/usr/bin/env node
/**
 * pi-agx CLI. Plain JS ESM with no typeScript syntax of its own, so it runs
 * directly from npx. The shared modules under `src/` are plain TypeScript
 * (types only); this file loads them with a small adapter described below so
 * the CLI works both from a checkout and from an installed node_modules tree.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HELP = `pi-agx - Gemini models for Pi through the agx gateway

Usage:
  pi-agx help                     Show this help
  pi-agx doctor                   Check Node, Python, curl, Pi CLI, agx bundle, login and gateway
  pi-agx setup [--local <path>]   Install into Pi, log in, start the gateway
  pi-agx install [--local <path>] Alias for setup
  pi-agx login [args...]          Run bundled agx login (e.g. --chrome, --browser edge, --from-stdin)
  pi-agx start | stop | status    Manage the local gateway
  pi-agx models                   List models served by the gateway
  pi-agx remote <url> [apiKey]    Use a remote gateway (saved to ~/.pi/agent/agx.json)
  pi-agx local                    Switch back to the local gateway
  pi-agx agx <args...>            Pass arguments straight to the bundled agx CLI
  pi-agx version                  Print the pi-agx version

Inside Pi, use the /agx command for the same operations.`;

/**
 * Convert TypeScript source to plain JS with this Node's public
 * `module.stripTypeScriptTypes` API (transform mode also handles enums and
 * namespaces).
 */
function stripTypes(code) {
  const mod = process.getBuiltinModule?.("node:module");
  if (typeof mod?.stripTypeScriptTypes === "function") {
    const originalEmit = process.emitWarning;
    const silence = () => {};
    try {
      // The API is flagged experimental; keep the CLI output clean meanwhile.
      process.emitWarning = silence;
      return mod.stripTypeScriptTypes(code, { mode: "strip" });
    } finally {
      process.emitWarning = originalEmit;
    }
  }
  throw new Error("this Node build cannot transform TypeScript");
}

/**
 * Load the shared modules. Node handles a checkout directly; an installed copy
 * falls back to jiti (bundled with Pi) and finally to a transformed mirror.
 */
async function loadModules(packageRoot) {
  try {
    return {
      runtime: await import(pathToFileURL(path.join(packageRoot, "src", "runtime.ts")).href),
      gateway: await import(pathToFileURL(path.join(packageRoot, "src", "gateway.ts")).href),
    };
  } catch (err) {
    if (err?.code !== "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING") throw err;
  }
  const viaJiti = await loadWithJiti(packageRoot);
  if (viaJiti) return viaJiti;
  const mirrored = mirrorTsModules(packageRoot);
  return {
    runtime: await import(pathToFileURL(mirrored.runtime).href),
    gateway: await import(pathToFileURL(mirrored.gateway).href),
  };
}

/** Reuse Pi's own TypeScript loader when Pi is installed next to this CLI. */
async function loadWithJiti(packageRoot) {
  try {
    const require = process.getBuiltinModule?.("node:module")?.createRequire?.(import.meta.url);
    if (!require) return null;
    let jitiPath = null;
    try {
      jitiPath = require.resolve("jiti");
    } catch {
      // Look for Pi's bundled loader next to the running Node binary.
      const candidates = [];
      const piAgentDir = process.env.PI_MANAGED_INSTALL_ROOT
        ? path.dirname(process.env.PI_MANAGED_INSTALL_ROOT)
        : null;
      if (piAgentDir) {
        candidates.push(path.join(piAgentDir, "node_modules", "jiti"));
      }
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          jitiPath = candidate;
          break;
        }
      }
    }
    if (!jitiPath) return null;
    const jiti = await import(pathToFileURL(jitiPath).href);
    const create = jiti.createJiti ?? jiti.default?.createJiti ?? jiti.default;
    if (typeof create !== "function") return null;
    const loader = create(path.join(packageRoot, "noop.mjs"), { interopDefault: true });
    return {
      runtime: await loader.import(path.join(packageRoot, "src", "runtime.ts")),
      gateway: await loader.import(path.join(packageRoot, "src", "gateway.ts")),
    };
  } catch {
    return null;
  }
}

/** Print an error and exit without touching any package state. */
function fail(message) {
  console.error(`pi-agx: ${message}`);
  process.exit(1);
}

/**
 * Node refuses to strip TypeScript types for files under node_modules, which
 * is exactly where npx and `pi install npm:pi-agx` put this package. Prefer
 * the public `module.stripTypeScriptTypes` API, then Pi's own loader (jiti,
 * shipped with Pi and therefore able to read .ts anywhere), and only then a
 * temporary copy of the sources that this Node can strip.
 */
function mirrorTsModules(packageRoot) {
  const sources = {
    runtime: path.join(packageRoot, "src", "runtime.ts"),
    gateway: path.join(packageRoot, "src", "gateway.ts"),
  };
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agx-modules-"));
  const cleanup = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: the temp directory is discarded by the OS anyway.
    }
  };
  const copied = {};
  try {
    for (const [name, from] of Object.entries(sources)) {
      const to = path.join(dir, `${name}.mjs`);
      // Relative .ts imports must point at the mirrored .mjs files.
      const code = stripTypes(readFileSync(from, "utf8"))
        .replace(/(from\s*["\x27])(\.{1,2}\/[^"\x27]*?)\.ts(["\x27])/g, "$1$2.mjs$3")
        .replace(/(import\s*\(\s*["\x27])(\.{1,2}\/[^"\x27]*?)\.ts(["\x27])/g, "$1$2.mjs$3");
      writeFileSync(to, code);
      copied[name] = to;
    }
    process.on("exit", cleanup);
    return copied;
  } catch (err) {
    cleanup();
    throw err;
  }
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.PI_AGX_PACKAGE_ROOT = packageRoot;

// Shared modules use type annotations only; Node 22.6 - 22.17 gate stripping
// behind a flag, so relaunch once with it before anything else happens.
if (typeof process.features?.typescript !== "string") {
  if (!process.allowedNodeEnvironmentFlags.has("--experimental-strip-types")) {
    fail("this Node build has no TypeScript support. Upgrade to Node >= 22.18 (or >= 23.6).");
  }
  const child = spawn(process.execPath, [...process.execArgv, "--experimental-strip-types", ...process.argv.slice(1)], {
    stdio: "inherit",
  });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
  child.on("error", (err) => fail(`failed to relaunch: ${err.message}`));
  await new Promise(() => {});
}

const { runtime, gateway } = await loadModules(packageRoot);

const {
  detectPython,
  getAgxHomeDir,
  getAgxPyzPath,
  getPackageRoot,
  getPiAgxConfigPath,
  hasLocalCookie,
  loadPiAgxConfig,
  maskSecret,
  PI_AGX_VERSION,
  readLocalGatewayConfig,
  runAgx,
  savePiAgxConfig,
} = runtime;
const { checkGatewayHealth, ensureLocalGateway, resolveEndpoint, stopLocalGateway } = gateway;

/** Capture child output for commands that render their own report. */
async function runCaptured(command, args) {
  return await new Promise((resolve) => {
    let child;
    try {
      const useCmdShim = process.platform === "win32" && (command === "pi" || command.endsWith(".cmd") || command.endsWith(".bat"));
      const spawnCmd = useCmdShim ? (process.env.ComSpec || "cmd.exe") : command;
      const spawnArgs = useCmdShim ? ["/d", "/s", "/c", command, ...args] : args;
      child = spawn(spawnCmd, spawnArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: err.message });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr + err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Run the bundled agx CLI with inherited stdio so interactive prompts work. */
async function runInteractive(args) {
  const python = await detectPython();
  if (!python) {
    console.error("pi-agx: Python 3.8+ not found. Install Python or set AGX_PYTHON.");
    return 127;
  }
  const pyz = getAgxPyzPath();
  if (!existsSync(pyz)) {
    console.error(`pi-agx: bundled agx runtime missing at ${pyz}`);
    return 127;
  }
  return await new Promise((resolve) => {
    const child = spawn(python.command, [...python.prefixArgs, pyz, ...args], {
      stdio: "inherit",
      env: { ...process.env, AGX_HOME: getAgxHomeDir(), PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      windowsHide: true,
    });
    child.on("error", (err) => { console.error(`pi-agx: ${err.message}`); resolve(127); });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const OK = "ok";
const WARN = "warn";
const FAIL = "fail";

function printCheck(status, label, detail = "") {
  const mark = status === OK ? "[ok]  " : status === WARN ? "[warn]" : "[fail]";
  console.log(`${mark} ${label}${detail ? ` - ${detail}` : ""}`);
}

/** Probe `command --version` with a short timeout; a hung or missing binary counts as unavailable. */
async function commandExists(command, args = ["--version"]) {
  const probe = runCaptured(command, args);
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: 124, stdout: "", stderr: "timed out" }), 8000);
    timer.unref?.();
  });
  const result = await Promise.race([probe, timeout]);
  return result.code === 0;
}

/** Collect doctor checks. Returns true when nothing failed. */
async function runDoctor() {
  const checks = [];
  const add = (status, label, detail) => {
    checks.push({ status, label, detail });
    printCheck(status, label, detail);
  };

  console.log(`pi-agx ${PI_AGX_VERSION} doctor`);
  console.log("");

  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 6);
  const stripOk = typeof process.features?.typescript === "string" || process.allowedNodeEnvironmentFlags.has("--experimental-strip-types");
  add(
    nodeOk && stripOk ? OK : FAIL,
    "Node.js",
    `v${process.versions.node}${stripOk ? "" : " (TypeScript stripping unavailable; need >= 22.18 or >= 23.6)"}`
  );

  const python = await detectPython();
  add(python ? OK : FAIL, "Python 3", python ? `${python.version} (${[python.command, ...python.prefixArgs].join(" ")})` : "not found; install Python 3.8+ or set AGX_PYTHON");

  const curl = await commandExists("curl");
  add(curl ? OK : WARN, "curl", curl ? "available" : "not found (only needed for manual cookie extraction)");

  const piCli = await commandExists("pi", ["--version"]);
  add(piCli ? OK : WARN, "Pi CLI", piCli ? "available" : "not on PATH; install Pi before running `pi-agx setup`");

  const pyz = getAgxPyzPath();
  let pyzOk = existsSync(pyz);
  if (pyzOk && python) {
    const help = await runAgx(["--help"], { timeoutMs: 30000 });
    pyzOk = help.code === 0;
    add(pyzOk ? OK : FAIL, "agx runtime", pyzOk ? `${path.basename(pyz)} runs (${python.version})` : `failed to run: ${(help.stderr || help.stdout).trim().split(/\r?\n/).pop()}`);
  } else {
    add(pyzOk ? WARN : FAIL, "agx runtime", pyzOk ? "found, but skipped because Python is missing" : `missing at ${pyz}`);
  }

  const loggedIn = hasLocalCookie();
  add(loggedIn ? OK : WARN, "Gemini login", loggedIn ? "cookie file present" : "not logged in; run pi-agx login");

  const cfg = loadPiAgxConfig();
  const endpoint = resolveEndpoint(cfg);
  if (cfg.mode === "remote") {
    const health = cfg.remoteUrl ? await checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey) : { ok: false, models: [], error: "no remote URL configured" };
    add(health.ok ? OK : FAIL, "Remote gateway", health.ok ? `${endpoint.baseUrl} (${health.models.length} models, key ${maskSecret(endpoint.apiKey)})` : `${endpoint.baseUrl}: ${health.error ?? "unreachable"}`);
  } else {
    const health = loggedIn ? await checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey) : { ok: false, models: [], error: "not logged in" };
    add(health.ok ? OK : WARN, "Local gateway", (health.ok ? `${endpoint.baseUrl} (${health.models.length} models)` : `${endpoint.baseUrl}: ${health.error ?? "unreachable"}`) + "; run pi-agx start");
  }

  add(OK, "Config", process.env.AGX_HOME ? "using AGX_HOME override" : "~/.pi/agent/agx.json");
  console.log("");
  const failed = checks.filter((c) => c.status === FAIL);
  if (failed.length > 0) {
    console.log(`${failed.length} check(s) failed. Fix them and run \`pi-agx doctor\` again.`);
    return false;
  }
  console.log("All required checks passed.");
  return true;
}

async function piInstallSource(localPath) {
  if (localPath) return path.resolve(localPath);
  return "npm:pi-agx";
}

async function commandSetup(args) {
  const localIdx = args.indexOf("--local");
  const localPath = localIdx >= 0 ? (args[localIdx + 1] ?? getPackageRoot()) : undefined;
  console.log("Checking environment...\n");
  const healthy = await runDoctor();
  if (!healthy && !localPath) {
    console.error("\nCannot continue setup until the failed checks above are fixed.");
    return 1;
  }
  console.log("");

  const source = await piInstallSource(localPath);
  console.log(`Installing into Pi: ${source}`);
  const install = await runCaptured("pi", ["install", source]);
  if (install.code !== 0) {
    console.error(`pi install failed (exit ${install.code}):`);
    console.error((install.stderr || install.stdout).trim());
    return install.code;
  }
  console.log("Pi package installed.");
  console.log("");

  if (!hasLocalCookie()) {
    console.log("No Gemini session found. Running `agx login --chrome`...");
    const loginCode = await runInteractive(["login", "--chrome"]);
    if (loginCode !== 0 || !hasLocalCookie()) {
      console.error("Login did not complete. Re-run `pi-agx login` (e.g. `pi-agx login --from-stdin`).");
      return loginCode || 1;
    }
    console.log("Logged in.");
    console.log("");
  }

  const cfg = loadPiAgxConfig();
  if (cfg.mode === "remote" && cfg.remoteUrl) {
    console.log(`Configured for remote gateway ${cfg.remoteUrl}; skipping local gateway start.`);
  } else {
    console.log("Starting local gateway...");
    const gatewayState = await ensureLocalGateway(cfg, { pollMs: 15000 });
    if (!gatewayState.running) {
      console.error(`Gateway did not start: ${gatewayState.error ?? "unknown error"}`);
      return 1;
    }
    console.log(`Gateway ready at ${gatewayState.baseUrl} (${gatewayState.models.length} models).`);
  }

  console.log("");
  console.log("Next steps:");
  console.log("  1. Start Pi and run /model, then pick a model under AGX (Gemini Web).");
  console.log("  2. Inside Pi, `/agx status` shows gateway state; `/agx models` refreshes the list.");
  return 0;
}

async function commandStatus() {
  const cfg = loadPiAgxConfig();
  const endpoint = resolveEndpoint(cfg);
  const python = await detectPython();
  const local = readLocalGatewayConfig();
  console.log(`pi-agx ${PI_AGX_VERSION}`);
  console.log(`mode:     ${cfg.mode}${cfg.mode === "remote" ? ` (${cfg.remoteUrl ?? "unset"})` : ""}`);
  console.log(`baseUrl:  ${endpoint.baseUrl}`);
  console.log(`api:      ${endpoint.api}`);
  console.log(`apiKey:   ${maskSecret(endpoint.apiKey)}`);
  console.log(`python:   ${python ? python.version : "not found"}`);
  console.log(`login:    ${hasLocalCookie() ? "logged in" : "not logged in"}`);
  if (local) console.log(`gateway:  configured on port ${local.port}`);
  const health = await checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey);
  console.log(`health:   ${health.ok ? `ok (${health.models.length} models)` : `unreachable: ${health.error ?? "unknown"}`}`);
  if (health.models.length > 0) for (const model of health.models) console.log(`  - ${model.id}`);
  console.log(`config:   ${getPiAgxConfigPath()}`);
  return health.ok ? 0 : 1;
}

async function commandModels() {
  const cfg = loadPiAgxConfig();
  const endpoint = resolveEndpoint(cfg);
  const health = await checkGatewayHealth(endpoint.baseUrl, endpoint.apiKey);
  if (!health.ok) {
    console.error(`pi-agx: gateway unreachable at ${endpoint.baseUrl}: ${health.error ?? "unknown error"}`);
    return 1;
  }
  for (const model of health.models) console.log(model.id);
  return 0;
}

async function commandStart() {
  if (!hasLocalCookie()) {
    console.error("pi-agx: not logged in. Run `pi-agx login` first.");
    return 1;
  }
  const cfg = loadPiAgxConfig();
  const state = await ensureLocalGateway(cfg, { pollMs: 15000 });
  if (state.running) {
    console.log(`Gateway ready at ${state.baseUrl} (${state.models.length} models).`);
    return 0;
  }
  console.error(`pi-agx: gateway failed to start: ${state.error ?? "unknown error"}`);
  return 1;
}

async function commandStop() {
  if (!(await detectPython())) {
    console.error("pi-agx: Python 3.8+ not found. Install Python or set AGX_PYTHON.");
    return 127;
  }
  const result = await stopLocalGateway();
  if (result.output) console.log(result.output);
  return result.code;
}

function commandRemote(args) {
  const [url, apiKey = ""] = args;
  if (!url) {
    console.error("usage: pi-agx remote <url> [apiKey]");
    return 1;
  }
  const cfg = loadPiAgxConfig();
  savePiAgxConfig({ ...cfg, mode: "remote", remoteUrl: url, remoteApiKey: apiKey });
  console.log(`Saved remote gateway ${url} (apiKey ${maskSecret(apiKey)}) to ${getPiAgxConfigPath()}.`);
  console.log("Restart Pi (or run /agx remote in a session) to use it.");
  return 0;
}

function commandLocal() {
  const cfg = loadPiAgxConfig();
  savePiAgxConfig({ ...cfg, mode: "local" });
  console.log(`Switched to local mode (port ${cfg.port}). Run \`pi-agx start\` if the gateway is not running.`);
  return 0;
}

async function main(argv) {
  const [command = "help", ...args] = argv;
  switch (command) {
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    case "version":
    case "--version":
    case "-v":
      console.log(PI_AGX_VERSION);
      return 0;
    case "doctor":
      return (await runDoctor()) ? 0 : 1;
    case "setup":
    case "install":
      return await commandSetup(args);
    case "login":
      return await runInteractive(["login", ...args]);
    case "agx":
      return await runInteractive(args);
    case "start":
      return await commandStart();
    case "stop":
      return await commandStop();
    case "restart": {
      await commandStop();
      return await commandStart();
    }
    case "status":
      return await commandStatus();
    case "models":
      return await commandModels();
    case "remote":
      return commandRemote(args);
    case "local":
      return commandLocal();
    default:
      console.error(`pi-agx: unknown command "${command}"\n`);
      console.log(HELP);
      return 1;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(`pi-agx: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}