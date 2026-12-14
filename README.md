# pi-agx

> [!WARNING]
> **Account ban risk:** There have been reports on X of users getting banned for using
> Gemini Web cookie-bridging tools like `agx`. It is unclear how high the risk is, so
> **do not use your main Google account**. I only tested this briefly and it worked,
> so if any brave adventurers on alt accounts want to give it a spin, go ahead at your
> own risk!

A thin, cross-platform [Pi](https://pi.dev) wrapper and `npx` package around
[xsser/agx](https://github.com/xsser/agx).

All of the actual Gemini Web / BG3 protocol and gateway work is done by
**[xsser/agx](https://github.com/xsser/agx)** (MIT). `pi-agx` simply wraps it so it is
easy to install and use inside Pi across Linux, macOS and Windows:

- **Pi extension**: registers `agx` in Pi's `/model` picker and adds `/agx` commands
  (including a multi-account picker for users with multiple Google accounts/subscriptions).
- **CLI**: `npx pi-agx` for setup, login, status and gateway management.
- **Cross-platform bundle**: bundles `xsser/agx` as a single Python zipapp (`vendor/agx.pyz`)
  with small Windows compatibility shims (`msvcrt`/Win32 process helpers) and Firefox/Zen/Helium
  browser cookie support.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js 22.6 or newer | Pi itself runs on Node. |
| Python 3.8 or newer | Used to run the bundled agx runtime. `python`, `python3` or the Windows `py` launcher are detected automatically; set `AGX_PYTHON` to point at a specific interpreter. |
| Pi | Install from [pi.dev](https://pi.dev). |

On Windows, install Python from [python.org](https://www.python.org/downloads/windows/) and
tick "Add python.exe to PATH". The Microsoft Store build works too.

## Quick start

```bash
npx pi-agx setup
```

`setup` checks your environment, installs the package into Pi (`pi install npm:pi-agx`),
logs in to Gemini with agx, starts the local gateway and prints the next steps.

Then start `pi`, run `/model`, and pick a model under `AGX (Gemini Web)`.

### Install the Pi extension only

```bash
pi install npm:pi-agx
```

To use a checkout of this repository instead of the registry:

```bash
pi install ./path/to/pi-agx
# or, from the repository with the CLI handling setup:
npx pi-agx setup --local .
```

## CLI

```text
pi-agx help                     Show help
pi-agx doctor                   Check Node, Python, curl, Pi CLI, agx bundle, login, gateway
pi-agx setup [--local <path>]   Install into Pi, log in, start the gateway
pi-agx install [--local <path>] Alias for setup
pi-agx login [args...]          Run bundled agx login (--chrome, --browser <name>, --from-stdin, ...)
pi-agx start | stop | restart   Manage the local gateway
pi-agx status                   Show mode, endpoint, protocol, login and gateway health
pi-agx models                   List models served by the gateway
pi-agx remote <url> [apiKey]    Use a remote gateway
pi-agx local                    Switch back to the local gateway
pi-agx agx <args...>            Pass arguments straight to the bundled agx CLI
```

`pi-agx doctor` exits non-zero when a required check fails, which makes it usable in
CI or a setup script.

## The `/agx` command in Pi

| Command | Effect |
|---|---|
| `/agx` or `/agx status` | Mode, Python version, cookie status, gateway health, base URL, protocol and model count. |
| `/agx menu` | Open an interactive menu for status, switching Google accounts, refreshing models, restarting the gateway, or toggling the protocol. |
| `/agx login` | Scan local browsers for Gemini sessions across Google account slots `0..2`. If multiple accounts are found, opens an interactive picker sorted by tier (`Ultra` > `Pro` > `Fast`). Falls back to paste if browser scan fails. |
| `/agx accounts` / `/agx switch` | Re-scan and switch between signed-in Google accounts (useful for multiple subscriptions). |
| `/agx login --authuser 1` | Log in directly to a specific Google account slot (`u0`, `u1`, `u2`, ...). |
| `/agx login paste` | Paste a Cookie or "Copy as cURL" string without leaving Pi. |
| `/agx login --browser zen` | Limit the browser scan to one browser (`chrome`, `edge`, `brave`, `arc`, `helium`, `zen`, `firefox`, `librewolf`, `floorp`). |
| `/agx start` / `/agx stop` / `/agx restart` | Control the local gateway and refresh the model list. |
| `/agx models` | Fetch live models from the gateway and re-register the provider. |
| `/agx remote <url> [apiKey]` | Save and test a remote gateway. |
| `/agx local` | Switch back to the local gateway. |
| `/agx protocol anthropic\|openai` | Choose the Anthropic Messages or OpenAI Completions wire protocol. |

After `/agx login`, the provider is re-registered immediately with the live model list,
so `/model` shows the new models without restarting Pi.

When an `agx` model is active, Pi's TUI footer status badge displays the current mode
and account slot (for example `agx: u1 · local`, `agx: local`, `agx: remote`, or
`agx: logged out`).

Startup never blocks on the network: gateway checks run in the background with a short
timeout, and the extension falls back to the bundled model list (`gemini-4-neon`,
`gemini-4-carbon`, `gemini-4-hydrogen`) when the gateway is not reachable.

## Configuration

Settings live in `~/.pi/agent/agx.json` (created with `0600` permissions on Linux and macOS).

```json
{
  "mode": "local",
  "api": "anthropic-messages",
  "autoStart": true,
  "port": 18080,
  "browser": ""
}
```

| Field | Meaning |
|---|---|
| `mode` | `local` (bundled agx gateway) or `remote` (another gateway). |
| `remoteUrl` / `remoteApiKey` | Endpoint used when `mode` is `remote`. |
| `api` | `anthropic-messages` or `openai-completions`. |
| `autoStart` | Start the local gateway at Pi startup when a login exists. |
| `port` | Local gateway port (default `18080`). |
| `browser` | Preferred browser for `agx login --chrome` (`""` means auto-detect). |

### Remote gateways

Any gateway that speaks the Anthropic Messages or OpenAI Completions API works:

```bash
pi-agx remote https://gateway.example.com sk-your-key
# back to the local gateway
pi-agx local
```

Base URLs are normalized for you: a trailing `/v1` is stripped for the Anthropic
protocol and added for the OpenAI protocol.

### Environment variables

| Variable | Purpose |
|---|---|
| `AGX_PYTHON` | Python interpreter (or launcher plus arguments, e.g. `py -3`). |
| `AGX_HOME` | Directory holding agx state (`cookie.txt`, `gateway_config.json`). Defaults to `$XDG_CONFIG_HOME/agx` or `~/.config/agx`. |

## Troubleshooting

Run `npx pi-agx doctor` first. It reports every requirement and the exact reason a check failed.

- **`python: not found`**: install Python 3.8+ or set `AGX_PYTHON`.
- **`gateway unreachable`**: run `npx pi-agx start` and check `npx pi-agx status`.
- **Browser scan finds no session**: log in to Gemini in your browser first, or use
  `/agx login paste` with a "Copy as cURL" of a `gemini.google.com` request.
- **Models missing from `/model`**: run `/agx models` inside Pi to refresh the catalog.
- **`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`**: only affects an old `pi-agx`
  installed under `node_modules`; update to the current version, whose CLI handles that layout.

## Security

`pi-agx` never prints cookies, pasted cURL strings or full API keys; keys are shown as
`agx_...xxxx`. Cookies stay in agx's own state directory and are only read by agx itself.

## Credits

All credit for the Gemini Web client, BG3 protocol implementation and local API gateway goes
to **[xsser/agx](https://github.com/xsser/agx)** (MIT). `pi-agx` is just a Pi extension
wrapper, CLI and small cross-platform compatibility layer around it. The bundled
`vendor/agx.pyz` is built from `xsser/agx` sources and distributed under its MIT license,
reproduced in `vendor/UPSTREAM-AGX-LICENSE`.

## AI disclosure

This project was built with substantial help from an AI coding agent. It was directed and
reviewed by a human, but expect the usual AI-written quirks. Found a bug? Issues and PRs
are welcome. :3

## License

MIT (c) wundervrc. See [LICENSE](./LICENSE).
