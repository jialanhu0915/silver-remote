# silver-remote 设计稿 v1

状态：**设计定稿，未实现**。代码一行未写。

> 本文件是历史设计记录：设计已实现，当前范围与行为以 README 为准。

## 1. 目标

把 `scripts/temp-ssh.sh`（WSL 里维护一条到远端 Linux 的 SSH 主连接）变成 pi coding agent 的可用形态，同时满足两种用法：

- **单工具**：模型能跑一条远端命令；
- **全代理**：`read`/`write`/`edit`/`bash` 整体作用在远端。

暴露哪些工具、开多大范围，**由使用者每次显式指定**。不存在按主机类型推断的默认策略，不存在"生产机特殊处理"。

## 2. 形态：一层内核 + 一层适配

```
silver-remote/
├── bin/pi-remote       # Windows Node CLI：读取 profile，并通过 argv 调用 wsl.exe
├── wsl/pi-remote-core  # WSL 侧 bash 内核（temp-ssh.sh 的演进）
├── src/index.ts        # pi extension（Windows 侧 pi 进程内）
├── src/wsl.ts          # 共用的 wsl.exe 调用封装
└── docs/design.md
```

**Windows 用户入口使用薄 Node CLI。** `pi-remote start|status|stop|exec` 由 Windows 侧 CLI 读取配置，再用 `spawn("wsl.exe", argv, { shell: false })` 调用 WSL 内核；Pi extension 复用同一调用封装。它不拼 PowerShell 命令字符串，参数按 argv 传递，并继承终端 stdin/stdout/stderr。这样 `start` 才能从 Windows PowerShell 使用交互 TTY，也让 CLI 和 extension 能读取同一份 profile 配置。TTY 透传已由直接调用 `wsl.exe` 实测；经 Node CLI 的继承行为仍需验收。

**WSL 发行版不硬编码。** profile 可选配置 `wsl_distribution`：未设置时使用 WSL 当前默认发行版；设置时用 `wsl.exe --distribution <name>` 显式选择。配置中只写用户自己的发行版名，不把任何具体发行版名称写进默认值、脚本或通用文档。不同发行版的文件系统和 socket 相互隔离，认证与后续复用必须解析到同一发行版；若用户更改 WSL 默认发行版，旧通道不会迁移，连接检查失败时必须报错，不能静默在另一个发行版重连。

**配置放包目录。** `config.toml`（与 `package.json` 同级）是 CLI 与 extension 共用的 profile 配置，保存别名、可选 WSL 发行版、远端身份、known_hosts 路径和 persist 默认值，不保存密码。（历史决定是放 `%APPDATA%`；现已改为跟着检出目录走，见 README。）这样 extension 无需先猜某个发行版或登录 WSL 才能找到 profile。WSL 内核只接收已解析的连接参数，不自行解析另一份 profile。

## 3. 连接身份与 socket 命名

**socket 路径由身份派生，不由 profile 名派生。**

```
dir    = /run/user/$(id -u)/pi-remote
socket = $dir/<sha256(wsl_distribution|user|host|port) 前 16 位>
```

- 使用哈希可避免在 socket 路径中放明文身份并控制路径长度；16 位十六进制只是 64-bit 截断，若同时支持大量 profile，应评估更长截断值。
- profile 改指向另一台机器会得到另一个 socket；但哈希**不验证现有 master 的连接配置**。会话必须固定已解析的 profile/连接参数，身份字段及配置变更语义仍需定义，不能声称哈希单独消除了旧连接误复用。
- `config.toml` 里的 profile 是「别名 → 可选 WSL 发行版 + 远端身份三元组 + known_hosts 路径」的映射表；不存密码。

保留原脚本的全部加固语义：

| 语义 | 原因 |
|---|---|
| 目录 `0700` + 属主校验 + 非符号链接校验 | 防 `/run/user` 残留目录被预创建/替换 |
| `-F /dev/null` | 不受用户 `~/.ssh/config` 影响 |
| `ForwardAgent=no` / `ForwardX11=no` / `ClearAllForwardings=yes` | 不转发 agent / X11 / 端口 |
| `StrictHostKeyChecking=yes` + `UserKnownHostsFile=<Windows 那份>` + `UpdateHostKeys=no` | 只信任已确认的主机密钥，且不写入 |
| `-T -o BatchMode=yes -o ProxyCommand=false`（执行阶段） | 通道消失时**失败**，不新建连接 |
| `ServerAliveInterval=45` / `CountMax=3` | 断网后自然失效 |

## 4. 认证：唯一入口，只有人类能触发

```
pi-remote start   [--profile NAME] [--persist TIME]
pi-remote status  [--profile NAME]
pi-remote stop    [--profile NAME]
pi-remote exec    [--profile NAME] COMMAND
```

- `start` 保留 `[[ -t 0 && -t 1 ]]` 守卫，确保密码提示有交互终端。它**不是调用方身份鉴别或安全边界**：任何拿到 TTY 的进程都能通过；已验证的只是普通 Pi 扩展子进程没有 TTY，而 PowerShell → WSL 的交互路径有 TTY。
- **extension 永不负责认证。** 检测不到通道时，只返回可执行提示：在 Windows 终端运行 `pi-remote start --profile <name>`；Windows CLI 按同一 profile 选择 WSL 发行版并转发交互终端。不许 extension 自己尝试认证、不许改走 askpass、不许重试。
- **askpass 方案不进 v1。** 无 TTY 时正确的降级是"人去做一次认证"，不是在代码里造第二个密码通道。

### persist

`ControlPersist` 由 `start` 决定，**不再硬编码**：

- Windows CLI：`pi-remote start --profile <name> --persist 30m`，值原样透传给 WSL 内核的 `-o ControlPersist=<value>`；时间格式由 ssh 自己解析（实测 `30s` → `controlpersist 30`），不自己写转换。
- 默认值来自配置，未配置时 `30m`（等于现行为）。
- 语义必须写进 `--help`：**空闲超时，不是授权后硬截止**。连续使用可以让一条连接活一整天。
- 运行中的 master 改不了 persist，要改就 `stop` + `start`。
- `status` 只报活/死（`ssh -O check`）。**不报"还剩多久"** —— ssh 不提供，自己记状态文件属于自造账本，不做。

## 5. 档位：off / exec / browse / full

| 档位 | 接管的工具 | 说明 |
|---|---|---|
| 默认（不加参数） | 无 | extension 加载但完全不接管，行为等于现在 |
| `--remote exec` | `remote_exec` | 一条命令一个工具 |
| `--remote browse` | `read` `ls` `find` | **不开放 shell** |
| `--remote full` | `read` `write` `edit` `bash` + `user_bash`（`!`） | 全部作用在远端 |

**未接管的工具必须不可用，绝不回落本机。** 手段是 `pi.setActiveTools()` 把不接管的工具从 active set 摘掉，而不是留一个会落回本地的同名工具 —— 后者会让模型以为在改远端、实际改的是本地路径。这是本设计里最容易写错的一处。

> 已由实现更新：`browse` 档未实现（给了就明确报错），实际档位与行为见 README。

**术语纪律**：`browse` 不是"只读权限"，只是"插件没暴露 shell 接口"。可执行名拦不住 shell 语义（`find -exec`、`sed -i`、`tee`、重定向全都能写）。真正的只读只能由远端账号/文件系统强制。

**权限文档原文**（写进 `--help` 和 README）：工具数量不等于权限大小。只开 `remote_exec`，模型依然拥有整个 SSH 账号的写权限。这个插件选的是"暴露哪些接口"，不是"授予多少权限"。

## 6. 可见性：证明"实际去了哪"，不只是"打算去哪"

- `before_agent_start` 改写系统提示里的 `Current working directory` 为目标路径，并写明目标别名；
- 每个工具结果带一行目标标识：`[target: <profile> <user>@<host>:<port>]`；
- footer 常显当前档位；
- 三者的分工：系统提示（模型视角）、结果标识（审计视角）、footer（当下视角）。任一单独都不够。

## 7. 错误语义

| 情况 | 行为 |
|---|---|
| 通道不存在 / 已失效 | 直接失败，返回可执行的修复提示；**不自动建连** |
| 远端命令非零退出 | 退出码原样回传，stderr 原样呈现 |
| 写类操作失败 | **不自动重试**。远端可能已经写完才断，重试会造成重复写入。此条写进 `write`/`edit` 工具的 `description`，因为模型默认会重试 |
| 输出过大 | `truncateTail`，50KB / 2000 行，全量落临时文件并把路径告诉模型 |
| 命令超时 | `remote_exec` 有可选 `timeout_seconds`，默认 300s |

## 8. 已实测的证据

| 事实 | 结果 | 方式 |
|---|---|---|
| Windows OpenSSH 不支持 ControlMaster | 确认（`ssh.exe -h` 无相关选项） | 本机 |
| 持久通道必须由 WSL 的 ssh 持有 | 确认（WSL `OpenSSH_10.6p2`） | 本机 |
| `wsl.exe` 的 localhost 代理告警 | 只在本机环境出现（WSL2 NAT 模式 + Windows 侧配置了 localhost 代理），不是工具行为，正常环境不会有；出现时无参数可关，只能带 `WSL_UTF8=1` 把它从 UTF-16LE 乱码变成 UTF-8 中文 | 本机 |
| `wsl.exe` 退出码透传 | 确认（`exit 42` → Windows 侧 42） | 本机 |
| PowerShell → wsl 的 TTY 透传 | 确认 `TTY-OK` | 用户实测 |
| `wslpath -u 'C:\Users\...\known_hosts'` | → `/mnt/c/Users/.../known_hosts`，可读 | 本机 |
| `-o "UserKnownHostsFile=\"$k\""` 双层引号 | ssh 解析为裸路径，无残留引号（`ssh -G`） | 本机 |
| 非交互环境下 `start` | `rc=1`，输出 `Open start in an interactive terminal.`，未建连 | 本机 |
| `ControlPersist=30s` 被 ssh 解析 | `controlpersist 30`（秒） | 本机 `ssh -G` |
| **完整 `start`/`stop` 在 PowerShell 里可用** | 密码提示正常出现 → `Master running (pid=30830)` → `Exit request sent.` | **用户实测** |
| `ssh -fMN` 认证失败会返回非零 | 确认（`Permission denied` → 前台非零）。**原脚本第二行 `-O check` 不是用于补认证失败**，只用于覆盖"master 起来后立即死掉" | 本机 |

## 9. 验收清单（实现后必跑）

1. **路由**：在本地与远端造同名、内容不同的标记文件，逐一验证 `read` / `edit` / 搜索 / `!` 的实际落点；再断开通道重试。**最重要的断言：本地文件从头到尾没被误改。**
2. **跨 Windows/WSL 传输**：含空格、引号、非 ASCII 的路径；含换行和二进制的内容往返比对；让远端命令失败一次，分别检查 stdout 字节、stderr 内容、退出码。注意：**不要按 `wsl:` 前缀无差别过滤诊断**，会连带吃掉真正的错误。
3. **交互认证**：真实 PowerShell 里验证 TTY、Ctrl+C 取消、密码错误三种情况；再从独立 pi 会话验证复用；最后 `stop` 之后确认只报错、不弹登录。

## 10. 明确的非目标

- CI / 无人值守使用（没有 TTY，用不了密码认证；要做得另设 key profile）
- 并发隔离、多主机同时在线
- 真正的"只读权限"（属于远端账号的事）
- 把工具开关描述成安全边界

## 11. 剩余待定

1. 验证 Windows Node CLI 经 `spawn` 继承 TTY、按 argv 传递路径/命令、回传退出码，并对 `wsl_distribution` 未配置（默认发行版）与显式配置两种情况分别测试。
2. 档位能否在会话内切换（`/remote off|exec|browse|full` 命令），还是只能在启动时定。倾向后者：切换档位等于改变作用域，中途改更难审计。
