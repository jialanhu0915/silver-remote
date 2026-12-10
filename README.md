English | [中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-green)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20%2B%20WSL2-0078D4)](#prerequisites)
[![Pi >= 1.8.0](https://img.shields.io/badge/pi-%3E%3D1.8.0-8A2BE2)](https://github.com/earendil-works/pi-coding-agent)

# silver-remote — one reusable SSH channel on Windows + WSL (with a Pi adapter)

```
caller (anything)            Windows CLI               WSL core            remote host
────────────────             ───────────               ────────            ───────────
Python · Node · Pi  ──▶  bin/pi-remote  ──▶  wsl.exe  ──▶  pi-remote-core ──▶ ssh master ──▶ sshd
                         argv · stdio                0700 run dir         reused, never reconnects
```

Status: **implemented and accepted offline** (`node --test`; no network, no real host, no model calls). This file is the entry point and the essentials; details are under "Docs" and everything unverified is in [docs/testing.md](docs/testing.md).

## What this is

- **A Windows-side command-line tool** that holds **one reusable SSH master connection** inside WSL: `start` opens it and leaves it on the WSL side, `exec` / `status` / `stop` reuse, query and close it. `exec` only reuses and never connects, so any ecosystem that can spawn a subprocess (Node, Python, PowerShell, Go, Rust ...) can drive it as an ordinary command-line program - no SDK, no global install.
- **Pi is one of the adapters** (`adapters/pi/`, requires Pi >= 1.8.0): it wires that CLI into two extension tiers, `exec` (one remote command tool) and `full` (`read`/`write`/`edit`/`bash` and `!` / `!!` acting on the remote side). When Pi is not installed, not started, or the extension is not loaded, the CLI and the WSL core work as usual.
- **One-way dependency**: the CLI and the core do not depend on Pi; the extension is merely an ordinary subprocess caller of the CLI - it does not import `src/`, does not read profiles, and never touches WSL or ssh directly.
- **Not** an SDK, not an MCP server, no autonomous agent, no published package, no resident service; the only long-lived thing is the SSH master started by `start`, held by the WSL core.

Naming: the project is `silver-remote`; **the CLI command is still `pi-remote`** (`bin/pi-remote`, the `--help` text and every command example use it), and the config namespace is still `pi-remote` (`config.toml`, `PI_REMOTE_CONFIG`). The rename only changed the project name, never this published command.

## Layout

| Path | Role |
|---|---|
| `bin/pi-remote` | Windows entry (`node bin/pi-remote ...`) |
| `config.example.toml` | config template (copy it to `config.toml` and fill it in; `config.toml` is not committed) |
| `src/` | command dispatch and argv construction (`cli.js`), profile loading and validation (`config.js`), restricted TOML parser (`toml.js`, no third-party dependencies), `wsl.exe` invocation and error mapping (`wsl.js`) |
| `wsl/pi-remote-core` | WSL bash core |
| `adapters/pi/` | Pi extension entry (`index.js`), `--remote` decision and `remote_exec` (`remote-exec.js`, independent of Pi, loadable directly by `node --test`), the `full` tier's remote path model and operations of the built-in tools (`remote-full.js`), the only place that spawns a process (`cli-transport.js`) |
| `test/` | reproducible tests (Node unit tests + WSL core suite + real `wsl.exe` probe + public-entry black box + offline smoke for the Pi adapter, the `full` tier and an installed Pi) |
| `docs/` | `usage.md`, `pi-adapter.md`, `testing.md`, `design.md` (historical design record), `manual-probe.md` (manual network-free probes) |

## Quick start

### Prerequisites

- Windows x64 and Node.js >= 20 (no npm dependencies)
- WSL2 with `ssh`, `sha256sum` and `wslpath` for profiles using the default `wsl` backend. Profiles set to `backend = "native"` use the packaged helper and do not need WSL.

### Configure

The repository only ships `config.example.toml` (it is never read automatically), so copy it and fill in your values; `config.toml` is already in `.gitignore`, **stores no password**, and can be replaced by pointing `PI_REMOTE_CONFIG` at another file. Fields and validation: [`docs/usage.md`](docs/usage.md) (in Chinese).

```powershell
Copy-Item ./config.example.toml ./config.toml
```

For a Windows x64 release bundle, unzip it to a writable directory, copy `config.example.toml` to `config.toml`, and edit that profile. Existing profiles default to WSL. To use the bundled Windows SSH helper instead, add `backend = "native"` under the selected `[profiles.NAME]`. The helper is version-checked by `pi-remote`; do not replace it with a build from another release. Start authentication from an interactive Windows terminal. The helper prompts for a password without echoing it.

### Channel commands

```powershell
node bin/pi-remote start  --profile work [--persist 30m]   # must run in an interactive terminal
node bin/pi-remote status --profile work                   # 0=alive, non-zero=absent/not answering
node bin/pi-remote exec   --profile work -- uname -a       # reuse only, never connects
node bin/pi-remote stop   --profile work
node bin/pi-remote --help
```

Exit codes, `persist` and the ambiguity of `255`: [`docs/usage.md`](docs/usage.md) (in Chinese).

### Local stdio MCP

Run `node bin/pi-remote-mcp --profile work` as a local stdio MCP server. It exposes one `remote_exec` tool bound to that selected profile. Start the session yourself with `pi-remote start --profile work`; MCP never authenticates, connects, retries, or falls back. The tool invokes the public CLI, drains both output streams, and limits returned presentation to the last 64 KiB per stream. A timeout or interruption reports an unknown outcome and does not retry.

### In Pi

```powershell
pi -e C:\src\silver-remote\adapters\pi\index.js --remote exec --remote-profile work
pi -e C:\src\silver-remote\adapters\pi\index.js --remote full --remote-profile work --remote-cwd /srv/app
```

`package.json`'s `pi.extensions` already declares `./adapters/pi/index.js`, so this package is itself a Pi package (`pi install` is out of scope for this round: only direct `-e` loading is supported). Both tiers are chosen explicitly by the user on every start; tier matrix and error semantics: [`docs/pi-adapter.md`](docs/pi-adapter.md) (in Chinese).

## The two modes

- **`--remote exec`**: adds exactly one tool, `remote_exec` (arguments: `command` and optional `timeout_seconds`); each call is a `pi-remote exec ... -- sh -c <command>` subprocess that only reuses an existing master, and local tools plus `!` / `!!` stay as they are.
- **`--remote full`**: replaces `read`/`write`/`edit`/`bash` with remote versions and intercepts `!` / `!!`, drops `grep`/`find`/`ls`/`powershell` from the active set, and fails when the channel is down instead of falling back to local.

## Safety and limits

- **Which interfaces are exposed is not how much privilege is granted.** Both tiers run with the full privileges of the SSH account; this is not a permission boundary and not a sandbox.
- **Only a human in an interactive terminal can authenticate** (`start` needs a TTY). `exec`/`status`/`stop` and both tiers only reuse an existing master: no automatic connect, no reconnect, no retry, and a failed write does not mean nothing happened. When `exec` returns `255`, do not infer whether the command ran (ssh failing to use the channel and a remote command exiting `255` are indistinguishable).
- **Windows + WSL2 only**; password authentication only, `-F /dev/null`, `StrictHostKeyChecking=yes`, no agent/X11 forwarding, and the run directory must be `0700` owned by the current uid (details in [`docs/usage.md`](docs/usage.md), in Chinese). `--remote-profile` is a config alias re-resolved on every call, not a fixed identity.
- **`wsl.exe`'s localhost proxy warning only appears when your own environment hits that condition** (WSL2 NAT mode plus a localhost proxy configured on the Windows side); it is not tool behavior and normal environments never see it. The CLI passes `WSL_UTF8=1`, so when it does appear it is UTF-8 Chinese instead of UTF-16LE mojibake. Nothing is filtered by prefix, so real errors are never swallowed.

## License

MIT, see [`LICENSE`](LICENSE). Copyright (c) 2026 jialanhu0915.

## Docs

- [`docs/usage.md`](docs/usage.md) (in Chinese): the subprocess calling contract, config fields and validation, channel command details, exit codes and `255`, `persist` as an idle timeout, pitfalls, the Python example, SSH hardening and scope.
- [`docs/pi-adapter.md`](docs/pi-adapter.md) (in Chinese): tier matrix and error semantics, the `remote_exec` return format, the `full` remote path model / `R:` token drive / interception scope, the not-proxied list, and fail-closed behavior.
- [`docs/testing.md`](docs/testing.md) (in Chinese): test suites and counts, how to run them, the manual probe, and every unverified item.
- [`docs/design.md`](docs/design.md) (in Chinese): historical design record (current behavior is defined by `README.md` and the docs above).
- [`docs/manual-probe.md`](docs/manual-probe.md) (in Chinese): manual network-free probes for what automation cannot cover.
