/**
 * Runtime helpers for pi-agx: filesystem locations, Pi config persistence,
 * Python discovery and safe process spawning around the bundled `vendor/agx.pyz`.
 *
 * Pure Node stdlib, no third-party imports and no Pi imports, so the same code
 * is used by the Pi extension (`src/index.ts`) and the plain-JS CLI (`bin/pi-agx.mjs`).
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type AgxApi = "anthropic-messages" | "openai-completions";
export type AgxMode = "local" | "remote";

export interface PiAgxConfig {
  mode: AgxMode;
  remoteUrl?: string;
  remoteApiKey?: string;
  api: AgxApi;
  autoStart: boolean;
  port: number;
  browser: string;
}

export interface LocalGatewayConfig {
  port: number;
  apiKey: string;
  host: string;
}

export interface LocalAgxAccount {
  authuser?: string;
  email?: string;
}

export interface RunAgxOptions {
  /** Text piped to the child process stdin. Stdin is closed right after writing. */
  stdin?: string;
  /** Hard timeout in milliseconds. Defaults to 60000; `null` disables the timeout. */
  timeoutMs?: number | null;
  /** Extra environment variables for the child process. */
  env?: Record<string, string | undefined>;
}

export interface RunAgxResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface PythonInfo {
  /** Executable to spawn, e.g. `python3` or `C:\\Program Files\\Python312\\python.exe`. */
  command: string;
  /** Arguments inserted before the script path, e.g. `["-3"]` for the Windows `py` launcher. */
  prefixArgs: string[];
  /** Reported Python version, e.g. `3.12.4`. */
  version: string;
}

export const DEFAULT_PORT = 18080;

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(getPackageRoot(), "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // Fall back when package.json is unavailable.
  }
  return "0.1.4";
}

export const PI_AGX_VERSION = readPackageVersion();

const IS_WIN32 = process.platform === "win32";
/** Upper bound for the `--version` probe so a broken interpreter cannot stall callers. */
const PYTHON_PROBE_TIMEOUT_MS = 8000;

let cachedPython: PythonInfo | null | undefined;

export function getPackageRoot(): string {
  const fromEnv = (process.env.PI_AGX_PACKAGE_ROOT ?? "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  // src/runtime.ts -> <package root>. A trailing separator is stripped so
  // `path.dirname` lands on the package root instead of its parent.
  const here = fileURLToPath(import.meta.url);
  return path.dirname(path.dirname(here));
}

export function getAgxPyzPath(): string {
  return path.join(getPackageRoot(), "vendor", "agx.pyz");
}

export function getAgxHomeDir(): string {
  const fromEnv = (process.env.AGX_HOME ?? "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  const xdg = (process.env.XDG_CONFIG_HOME ?? "").trim();
  return path.join(xdg || path.join(os.homedir(), ".config"), "agx");
}

export function getPiAgxConfigPath(): string {
  return path.join(os.homedir(), ".pi", "agent", "agx.json");
}

export function defaultConfig(): PiAgxConfig {
  return {
    mode: "local",
    api: "anthropic-messages",
    autoStart: true,
    port: DEFAULT_PORT,
    browser: "",
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Coerce unknown JSON into a complete, validated config. Unknown fields are
 * dropped and invalid values fall back to defaults, so a hand-edited file can
 * never produce a half-configured runtime.
 */
export function normalizeConfig(raw: unknown): PiAgxConfig {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode === "remote" ? "remote" : obj.mode === "local" ? "local" : base.mode;
  const api =
    obj.api === "openai-completions"
      ? "openai-completions"
      : obj.api === "anthropic-messages"
        ? "anthropic-messages"
        : base.api;
  const portNum = typeof obj.port === "number" ? obj.port : Number.parseInt(String(obj.port ?? ""), 10);
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : base.port;
  return {
    mode,
    api,
    autoStart: typeof obj.autoStart === "boolean" ? obj.autoStart : base.autoStart,
    port,
    browser: typeof obj.browser === "string" ? obj.browser.trim() : base.browser,
    remoteUrl: asString(obj.remoteUrl),
    remoteApiKey: asString(obj.remoteApiKey),
  };
}

export function loadPiAgxConfig(configPath: string = getPiAgxConfigPath()): PiAgxConfig {
  try {
    return normalizeConfig(JSON.parse(readFileSync(configPath, "utf8")));
  } catch {
    // Missing file or invalid JSON both mean "no configuration yet".
    return defaultConfig();
  }
}

export function savePiAgxConfig(cfg: PiAgxConfig, configPath: string = getPiAgxConfigPath()): string {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(normalizeConfig(cfg), null, 2) + "\n";
  // Write atomically so a crash mid-write cannot corrupt the config.
  const tmp = path.join(dir, `.${path.basename(configPath)}.${process.pid}.tmp`);
  writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
  if (!IS_WIN32) {
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Best effort: some filesystems (e.g. FAT/exFAT mounts) reject chmod.
    }
  }
  try {
    // rename is atomic on POSIX and replaces an existing file on Windows too.
    renameSync(tmp, configPath);
  } catch (err) {
    try {
      writeFileSync(configPath, payload, { encoding: "utf8", mode: 0o600 });
    } catch {
      throw err;
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failures
    }
  }
  if (!IS_WIN32) {
    try {
      chmodSync(configPath, 0o600);
    } catch {
      // best effort
    }
  }
  return configPath;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
}

/**
 * Probe one Python candidate with `--version`. Returns null when the command is
 * missing, too old for zipapp imports, or not Python 3.
 */
async function probePython(command: string, prefixArgs: string[]): Promise<PythonInfo | null> {
  const args = [...prefixArgs, "--version"];
  const result = await new Promise<{ code: number; stdout: string; stderr: string } | null>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value: { code: number; stdout: string; stderr: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore: process may already be gone
      }
      finish(null);
    }, PYTHON_PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
  });
  if (!result || result.code !== 0) return null;
  const text = firstLine(`${result.stdout}\n${result.stderr}`);
  const match = /Python\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(text);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major !== 3 || minor < 8) return null;
  return { command, prefixArgs, version: match[0].replace(/^Python\s+/i, "") };
}

function pythonCandidates(): Array<{ command: string; prefixArgs: string[] }> {
  const fromEnv = (process.env.AGX_PYTHON ?? "").trim();
  if (fromEnv) {
    // `AGX_PYTHON` may contain a launcher plus arguments, e.g. "py -3".
    const parts = fromEnv.split(/\s+/).filter(Boolean);
    return [{ command: parts[0]!, prefixArgs: parts.slice(1) }];
  }
  if (IS_WIN32) {
    return [
      { command: "python", prefixArgs: [] },
      { command: "py", prefixArgs: ["-3"] },
      { command: "python3", prefixArgs: [] },
    ];
  }
  return [
    { command: "python3", prefixArgs: [] },
    { command: "python", prefixArgs: [] },
  ];
}

/**
 * Find a usable Python 3 interpreter. Results (including failures) are cached
 * for the lifetime of the process; call `resetPythonCache()` in tests.
 */
export async function detectPython(): Promise<PythonInfo | null> {
  if (cachedPython !== undefined) return cachedPython;
  for (const candidate of pythonCandidates()) {
    const found = await probePython(candidate.command, candidate.prefixArgs);
    if (found) {
      cachedPython = found;
      return found;
    }
  }
  cachedPython = null;
  return null;
}

export function resetPythonCache(): void {
  cachedPython = undefined;
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function getAgxGatewayConfigPath(agxHome: string = getAgxHomeDir()): string {
  return path.join(agxHome, "gateway_config.json");
}

/**
 * Read the local gateway config written by `agx gateway start`. Returns null
 * when the gateway was never initialised or the file is unreadable. The API key
 * is never returned here beyond the gateway's own first enabled key.
 */
export function readLocalGatewayConfig(agxHome: string = getAgxHomeDir()): LocalGatewayConfig | null {
  const file = getAgxGatewayConfigPath(agxHome);
  if (!existsSync(file)) return null;
  const cfg = readJsonObject(file);
  if (!cfg) return null;
  const portRaw = cfg.port;
  const port = typeof portRaw === "number" ? portRaw : Number.parseInt(String(portRaw ?? ""), 10);
  const keys = Array.isArray(cfg.keys) ? cfg.keys : [];
  let apiKey = "";
  for (const entry of keys) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.enabled === false) continue;
    const key = asString(record.key);
    if (key) {
      apiKey = key;
      break;
    }
  }
  const host = asString(cfg.host) ?? "127.0.0.1";
  return {
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT,
    apiKey,
    host: host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host,
  };
}

function normalizeAuthuser(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return String(value);
  const str = asString(value);
  return str && /^\d+$/.test(str) ? str : undefined;
}

function maskEmail(raw: string): string {
  const trimmed = raw.trim();
  const at = trimmed.indexOf("@");
  if (at > 0 && at < trimmed.length - 1) {
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1);
    if (/^[^*]{0,2}\*{2,}$/.test(local) || /^[^.]{1,2}\.{3}[^.]{0,2}$/.test(local)) return trimmed;
    const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return `${prefix}***@${domain}`;
  }
  return maskSecret(trimmed);
}

/**
 * Read non-secret local account metadata (`authuser` and masked `email`) from
 * `<agxHome>/session_state.json` and `<agxHome>/config.json`. Returns null when
 * neither file yields account info or files are absent/corrupt. Never reads
 * `cookie.txt` or exposes tokens.
 */
export function readLocalAgxAccount(agxHome: string = getAgxHomeDir()): LocalAgxAccount | null {
  const state = readJsonObject(path.join(agxHome, "session_state.json"));
  const config = readJsonObject(path.join(agxHome, "config.json"));
  const configAuth = config && typeof config.auth === "object" && config.auth !== null && !Array.isArray(config.auth)
    ? (config.auth as Record<string, unknown>)
    : null;

  const authuser = normalizeAuthuser(state?.authuser) ?? normalizeAuthuser(configAuth?.authuser);
  const rawEmail = asString(state?.email);
  const email = rawEmail ? maskEmail(rawEmail) : undefined;

  if (!authuser && !email) return null;
  const account: LocalAgxAccount = {};
  if (authuser) account.authuser = authuser;
  if (email) account.email = email;
  return account;
}

export function getAgxCookiePath(agxHome: string = getAgxHomeDir()): string {
  return path.join(agxHome, "cookie.txt");
}

/** True when `agx login` has stored a non-empty cookie file. */
export function hasLocalCookie(agxHome: string = getAgxHomeDir()): boolean {
  const file = getAgxCookiePath(agxHome);
  try {
    if (!statSync(file).isFile()) return false;
    return readFileSync(file, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Spawn `python <agx.pyz> ...args` and capture output. The zipapp is always run
 * through the discovered interpreter so it works identically on Windows, where
 * a `.pyz` is associated with the Python launcher rather than executable.
 *
 * Never rejects for a non-zero exit: callers inspect `code`. A timeout or a
 * failed spawn resolves with a non-zero `code` and a message in `stderr`.
 */
export async function runAgx(args: string[], opts: RunAgxOptions = {}): Promise<RunAgxResult> {
  const timeoutMs = opts.timeoutMs === undefined ? 60000 : opts.timeoutMs;
  const python = await detectPython();
  if (!python) {
    return { code: 127, stdout: "", stderr: "Python 3 was not found. Install Python 3.8+ or set AGX_PYTHON." };
  }
  const pyz = getAgxPyzPath();
  if (!existsSync(pyz)) {
    return { code: 127, stdout: "", stderr: `Bundled agx runtime not found at ${pyz}` };
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  env.PYTHONIOENCODING ??= "utf-8";
  env.PYTHONUTF8 ??= "1";

  return await new Promise<RunAgxResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(python.command, [...python.prefixArgs, pyz, ...args], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const timer =
      timeoutMs === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            try {
              child.kill();
            } catch {
              // ignore: process may already be gone
            }
          }, Math.max(1, timeoutMs));
    timer?.unref?.();
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (timedOut) {
        stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}agx timed out after ${timeoutMs}ms`;
        resolve({ code: code === 0 ? 124 : code, stdout, stderr });
        return;
      }
      resolve({ code, stdout, stderr });
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      stderr += err.message;
      finish(127);
    });
    child.on("close", (code) => finish(code ?? 1));
    if (!child.stdin) {
      finish(127);
      return;
    }
    child.stdin.on("error", () => {
      // EPIPE when the child exits before reading stdin; the exit code carries the outcome.
    });
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}

/**
 * Mask a secret for display: keeps a recognizable prefix and last 4 chars.
 * Empty values render as `(none)`; never returns the raw secret.
 */
export function maskSecret(value: string | undefined | null): string {
  const v = (value ?? "").trim();
  if (!v) return "(none)";
  if (v.length <= 8) return "*".repeat(v.length);
  const prefix = v.slice(0, v.indexOf("_") >= 0 && v.indexOf("_") <= 6 ? v.indexOf("_") + 1 : 4);
  return `${prefix}...${v.slice(-4)}`;
}

/** Resolve to `undefined` instead of throwing when the promise rejects or the signal aborts. */
export async function settle<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  try {
    return await promise;
  } catch {
    return undefined;
  }
}

/** Sleep for `ms`, waking early when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
