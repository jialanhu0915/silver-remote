[English](README.md) | 中文

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-green)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20%2B%20WSL2-0078D4)](#前置条件)
[![Pi >= 1.8.0](https://img.shields.io/badge/pi-%3E%3D1.8.0-8A2BE2)](https://github.com/earendil-works/pi-coding-agent)

# silver-remote — Windows + WSL 上一条可复用的 SSH 通道（含 Pi 适配器）

```
调用方（任意生态）          Windows CLI               WSL 内核              远端主机
───────────           ───────────               ────────              ────────
Python · Node · Pi  ──▶  bin/pi-remote  ──▶  wsl.exe  ──▶  pi-remote-core ──▶ ssh master ──▶ sshd
                         argv · stdio                0700 运行目录         只复用，不重连
```

状态：**已实现，并通过离线验收**（`node --test`，无网络、无真实主机、不调用模型）。本文是入口与要点；细节见「文档」，未验证项见 [`docs/testing.md`](docs/testing.md)。

## 这是什么

- **一个 Windows 侧的命令行工具**，在 WSL 里维持**一条可复用的 SSH master 连接**：`start` 建连并把它留在 WSL 侧，`exec` / `status` / `stop` 复用、查询、关闭它。`exec` 只复用、绝不建连，所以任何能起子进程的生态（Node、Python、PowerShell、Go、Rust……）都能把它当普通命令行程序调用，不需要 SDK、不需要全局安装。
- **Pi 是其中一个适配器**（`adapters/pi/`，要求 Pi >= 1.8.0）：把这条 CLI 接成扩展的两个档位，`exec`（一个远端命令工具）与 `full`（`read`/`write`/`edit`/`bash` 与 `!` / `!!` 作用在远端）。Pi 没装、没启动、没加载扩展时，CLI 与 WSL 内核照旧工作。
- **依赖方向单向**：CLI 与内核不依赖 Pi；扩展只是 CLI 的普通子进程调用方，不 import `src/`、不读 profile、不直接碰 WSL 或 ssh。
- **不是** SDK、不是 MCP server、没有自动化 agent、没有发布安装包、没有常驻服务；唯一的常驻物是 `start` 建起的那条 SSH master，由 WSL 内核持有。

命名：项目名是 `silver-remote`；**对外 CLI 命令名仍是 `pi-remote`**（`bin/pi-remote`、`--help` 文案、所有命令行示例都用它），配置文件命名空间仍是 `pi-remote`（`config.toml`、`PI_REMOTE_CONFIG`）。改名只改项目名，不动这条已公开的命令。

## 组成

| 路径 | 作用 |
|---|---|
| `bin/pi-remote` | Windows 入口（`node bin/pi-remote ...`） |
| `config.example.toml` | 配置模板（复制成 `config.toml` 再填；`config.toml` 不入库） |
| `src/` | 命令分发与 argv 构造（`cli.js`）、profile 读取与校验（`config.js`）、受限 TOML 解析（`toml.js`，无第三方依赖）、`wsl.exe` 调用与错误映射（`wsl.js`） |
| `wsl/pi-remote-core` | WSL bash 内核 |
| `adapters/pi/` | Pi 扩展入口（`index.js`）、`--remote` 决策与 `remote_exec`（`remote-exec.js`，不依赖 Pi，可被 `node --test` 直接加载）、`full` 档的远端路径模型与内置工具 operations（`remote-full.js`）、唯一启动进程的地方（`cli-transport.js`） |
| `test/` | 可复现测试（Node 单测 + WSL 内核套件 + 真实 `wsl.exe` 探针 + 公开入口黑盒 + Pi 适配器/`full` 档/已安装 Pi 的离线 smoke） |
| `docs/` | `usage.md`、`pi-adapter.md`、`testing.md`、`design.md`（历史设计记录）、`manual-probe.md`（手工无网络探针） |

## 快速开始

### 前置条件

- Windows x64。解压发行包后，在 `[profiles.work]` 内设置 `backend = "native"` 即可使用随包提供的 Windows helper。省略 `backend` 会使用 WSL2，此时发行版内需要 `ssh`、`sha256sum` 和 `wslpath`。
- Node.js >= 20（不需要安装任何依赖，`package.json` 无 `dependencies`）

### 配置

仓库里只提供 `config.example.toml`（不会被自动读取），复制一份再填；`config.toml` 已在 `.gitignore` 里，**不存密码**，也可以用 `PI_REMOTE_CONFIG` 指向别的文件。字段与校验见 [`docs/usage.md`](docs/usage.md)。

```powershell
Copy-Item ./config.example.toml ./config.toml
```

### 通道命令

```powershell
node bin/pi-remote start  --profile work [--persist 30m]   # 必须在交互终端里运行
node bin/pi-remote status --profile work                   # 0=活着，非零=没有/不应答
node bin/pi-remote exec   --profile work -- uname -a       # 只复用，绝不建连
node bin/pi-remote stop   --profile work
node bin/pi-remote --help
```

退出码、`persist` 与 `255` 的含糊性见 [`docs/usage.md`](docs/usage.md)。

### 本地 stdio MCP

运行 `node bin/pi-remote-mcp --profile work` 启动本地 stdio MCP 服务，仅暴露绑定到所选 profile 的 `remote_exec` 工具。请先手动运行 `pi-remote start --profile work`；MCP 不负责认证、连接、重试或回退。工具通过公开 CLI 执行命令，持续排空 stdout/stderr，并将每路展示输出限制为末尾 64 KiB。超时或中断会报告远端结果未知，不自动重试。

### 在 Pi 里使用

```powershell
pi -e C:\src\silver-remote\adapters\pi\index.js --remote exec --remote-profile work
pi -e C:\src\silver-remote\adapters\pi\index.js --remote full --remote-profile work --remote-cwd /srv/app
```

`package.json` 的 `pi.extensions` 已声明 `./adapters/pi/index.js`，所以这个包本身就是 Pi 包（`pi install` 不在本轮范围：目前只支持 `-e` 直接加载）。两档都由使用者每次显式指定；档位矩阵与错误语义见 [`docs/pi-adapter.md`](docs/pi-adapter.md)。

## 两种模式

- **`--remote exec`**：只新增一个 `remote_exec` 工具（参数为 `command` 与可选的 `timeout_seconds`），每次调用是一个 `pi-remote exec ... -- sh -c <command>` 子进程，只复用已有 master；本地工具与 `!` / `!!` 全部照旧。
- **`--remote full`**：把 `read`/`write`/`edit`/`bash` 换成远端版本并拦截 `!` / `!!`，`grep`/`find`/`ls`/`powershell` 从 active set 摘掉；链路断了就失败，不回落本地。

## 安全与限制

- **暴露哪些接口不等于给了多少权限。** 两档都以 SSH 账号的全部权限运行；不是权限边界，也不是沙箱。
- **只有人手在交互终端里跑 `start` 能认证**（`start` 需要 TTY）。`exec`/`status`/`stop` 与两个档位只复用已有的 master：不自动建连、不自动重连、不自动重试，写类操作失败不代表没生效。`exec` 返回 `255` 时不要推断命令是否执行过（ssh 没能用上通道与远端命令自己返回 `255` 无法区分）。
- **只支持 Windows + WSL2**；只允许密码认证，`-F /dev/null`、`StrictHostKeyChecking=yes`、不转发 agent/X11，运行目录必须 `0700` 且属主是当前 uid（细节见 [`docs/usage.md`](docs/usage.md)）。`--remote-profile` 是每次调用重新解析的配置别名，不是固定身份。
- **`wsl.exe` 的 localhost 代理告警只在你本机环境命中那个条件时才出现**（WSL2 NAT 模式下 Windows 侧配置了 localhost 代理），不是工具行为，正常环境不会有；CLI 带 `WSL_UTF8=1`，所以它出现时是 UTF-8 中文而不是 UTF-16LE 乱码。工具不做前缀过滤，避免吞掉真正的错误。

## 许可证

MIT，见 [`LICENSE`](LICENSE)。Copyright (c) 2026 jialanhu0915。

## 文档

- [`docs/usage.md`](docs/usage.md)：作为子进程调用契约、配置字段与校验、通道命令细节、退出码与 `255`、`persist` 是空闲超时、容易踩错的地方、Python 示例、SSH 加固与范围。
- [`docs/pi-adapter.md`](docs/pi-adapter.md)：档位矩阵与错误语义、`remote_exec` 返回格式、`full` 的远端路径模型 / token 盘符 `R:` / 拦截范围、不代理清单、fail-closed。
- [`docs/testing.md`](docs/testing.md)：测试分类与数量、怎么跑、手工探针，以及全部未验证项。
- [`docs/design.md`](docs/design.md)：历史设计记录（当前行为以 `README.md` 与上述文档为准）。
- [`docs/manual-probe.md`](docs/manual-probe.md)：自动化无法覆盖的手工无网络探针。
