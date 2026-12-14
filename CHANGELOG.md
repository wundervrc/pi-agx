# Changelog

All notable changes to pi-agx are documented in this file.

## [0.1.8]

### Documentation

- Add a prominent account-ban warning at the top of `README.md` noting reports on X and recommending alt accounts only.

## [0.1.7]

### Added

- Pi TUI footer status badge (`agx: u<N> · local`, `agx: remote`, `agx: logged out`) when an `agx/*` model is active, automatically cleared on other providers and refreshed on `/agx login`, `/agx logout`, `/agx remote` and `/agx local`.
- Interactive `/agx menu` picker for Status, Switch Google account, Refresh models, Restart gateway and Toggle protocol.
- `readLocalAgxAccount` helper with strict numeric `authuser` validation and hardened `maskEmail` checks.

## [0.1.6]

### Added

- Multi-account picker in `/agx login` and `/agx accounts` (alias `/agx switch`): probes Google account slots `0..2`, ranks them by tier (`Ultra / 4 Carbon` > `Pro / 4 Neon` > `Fast / 4 Hydrogen` > `Auto`), shows an interactive Pi selector when multiple accounts are found (with the highest tier recommended first) and persists the chosen `auth.authuser` slot.

## [0.1.5]

### Added

- Support `--authuser <n>` / `-u <n>` / `u<n>` in `/agx login` for multi-account Google browsers.
- Automatically probe `authuser=1` and `authuser=2` (and persist the working slot via `agx config set auth.authuser <n>`) when `authuser=0` redirects to `accounts.google.com`.

## [0.1.4]

### Fixed

- Preserve `PI_AGX_PACKAGE_ROOT` when loading mirrored modules from `node_modules`, so `vendor/agx.pyz` and `package.json` version always resolve cleanly under `npx pi-agx`.
- Invoke Windows `.cmd` shims (`pi`) via `cmd.exe /d /s /c` to avoid Node 26 `DEP0190` deprecation warnings.

## [0.1.3]

### Fixed

- Use `mode: "strip"` for `module.stripTypeScriptTypes` so `npx pi-agx` works on Node 26+.
- Enable shell resolution on Windows when invoking `pi` (`.cmd` shim) in `doctor` and `setup`.

## [0.1.2]

### Fixed

- Use `fileURLToPath` and `pathToFileURL` in `bin/pi-agx.mjs` so dynamic ESM imports work natively on Windows (`ERR_UNSUPPORTED_ESM_URL_SCHEME`).
- Read `PI_AGX_VERSION` dynamically from `package.json`.

## [0.1.1]

### Fixed

- Normalize `bin` entry path in `package.json` (`bin/pi-agx.mjs`) so `npx pi-agx` resolves cleanly on npm 12+.

## [0.1.0]

### Added

- Pi provider `agx` ("AGX (Gemini Web)") served by the bundled agx gateway.
- `/agx` command with `status`, `login [browser|paste]`, `logout`, `start`,
  `stop`, `restart`, `models`, `remote <url> [apiKey]`, `local` and
  `protocol <anthropic|openai>` subcommands.
- Live model discovery from the gateway with built-in fallback models.
- `pi-agx` CLI: `doctor`, `setup`/`install`, `login`, `start`, `stop`,
  `restart`, `status`, `models`, `remote`, `local` and `agx` pass-through.
- Cross-platform runtime helpers (Linux, macOS, Windows): Python 3 discovery
  (including the `py -3` launcher), safe config writes and bundled agx
  invocation.
- Remote mode for any gateway speaking the Anthropic Messages or OpenAI
  Completions API.
- The CLI loads its TypeScript modules from an installed `node_modules` tree
  too, where Node refuses to strip types; it uses the public
  `module.stripTypeScriptTypes` API, then Pi's bundled loader, then a
  transformed temporary copy.

[0.1.0]: https://github.com/wundervrc/pi-agx/releases/tag/v0.1.0
