# Pi 适配器：两种模式

把 `bin/pi-remote` 接进 Pi 的形态。要求 Pi >= 1.8.0（本项目在 1.8.0 上验收）；**仓库里没有 Pi 相关依赖**，不需要 `npm install`，不装 SDK，不往全局写配置。

## 启动方式

```powershell
# 开发/试用：-e 指向本仓库里的入口，用绝对路径
pi -e C:\src\silver-remote\adapters\pi\index.js --remote exec --remote-profile work
pi -e C:\src\silver-remote\adapters\pi\index.js --remote full --remote-profile work --remote-cwd /srv/app
```

`package.json` 的 `pi.extensions` 已声明 `./adapters/pi/index.js`，所以这个包本身就是一个 Pi 包（`pi install` 不在本轮范围：目前只支持 `-e` 直接加载）。两档都由使用者每次显式指定。

## 开关与档位

| 启动参数 | 结果 |
|---|---|
| 不加 `--remote` | 扩展加载但**完全不接管**：不读配置、不调用 CLI、不注册任何工具。本地工具、cwd、`!` / `!!` 全部照旧 |
| `--remote exec --remote-profile <name>` | **只**新增一个 `remote_exec` 工具，目标固定为该 profile 别名 |
| `--remote full --remote-profile <name> --remote-cwd <绝对 POSIX 目录>` | 把 `read`/`write`/`edit`/`bash` 换成远端版本，并拦截 `!` / `!!`；`grep`/`find`/`ls`/`powershell` 从 active set 摘掉 |
| `--remote full` 缺 `--remote-cwd`（或不是绝对 POSIX 目录） | **不报错退出，也不回落本地**：照旧注册远端工具与 `!` 拦截，但每次调用直接失败并说明配置问题（见「full 的错误语义」） |
| `--remote exec` 给了 `--remote-cwd` | 明确报错（`--remote-cwd` 只对 `full` 有效） |
| `--remote browse` / `off` / 其他值 | 明确报错（文案写明 `--remote browse is not implemented`，只支持 `exec` 与 `full`）并**不注册工具**：这两档没有任何代理承诺，不会退化成「以为接上了、其实在本地执行」 |
| `--remote exec` / `full` 缺 `--remote-profile` | 明确报错（要求显式非空别名；`full` 走上面的 fail-closed 路由） |
| 只有 `--remote-profile` 没有 `--remote` | 明确报错（不静默降级成本地） |

`--remote-profile` 是**每次调用都重新解析的配置别名，不是不可变连接身份**：profile 改成指向另一台机器后，同一个别名就跟着换目标；扩展自己从不读 profile，也不缓存解析结果。工具参数里没有任何指定目标/主机/账号的字段，别名不能由模型切换。

## `remote_exec` 做什么

- 参数只有 `command`（远端 shell 命令，在远端以 `sh -c <command>` 执行）和可选的 `timeout_seconds`（默认 300）。**没有**指定目标/主机/账号的参数。
- 每次调用都是一个独立子进程，argv 逐项分开、不经本地 shell：
  `<node> <检出目录的绝对路径>/bin/pi-remote exec --profile <name> -- sh -c <command>`
- **只复用**已经存在的 master：不 `start`、不 `stop`、不重连、不重试。通道没了就是失败，提示人去交互终端跑 `pi-remote start`。
- stdout 与 stderr 分开返回，各自截断到**末 2000 行 / 50KB**（复用 Pi 自带的 `truncateTail`）。
- 返回文本第一行固定是状态与目标别名：`[target: <name>] status=<ok|failed|indeterminate> exit=<code|none>`；只写别名，不写账号、地址或端口。
- Pi 的取消信号与 `timeout_seconds` **只取消本地等待**：结果标为 `indeterminate` 并说明远端命令去向未知（可能仍在跑），不会声称已经终止。
- 非零退出、`255`、以及 CLI 自身的运行时失败（退出码 `1`）都原样呈现并附说明：要不要重试由人决定，扩展不猜。

## 实际返回文本

这些是从真实 CLI（内核换成 `test/fixtures/argv-probe.sh`）跑出来的，只省略了 `wsl.exe` 那段 localhost 代理告警（该告警只在本机命中 WSL2 NAT + Windows 侧 localhost 代理的条件时出现，不是工具行为）：

成功：

```
[target: work] status=ok exit=0
--- stdout ---
argc=13
arg=exec
arg=--profile
arg=work
arg=--user
arg=adapter-user
arg=--host
arg=adapter-host.invalid
arg=--port
arg=2222
arg=--
arg=sh
arg=-c
arg=uname -a
stdin-begin
stdin-end

--- stderr ---
...
```

远端命令非零退出（`PROBE_RC=7`，stderr 同时在）：

```
[target: work] status=failed exit=7
--- stdout ---
...
--- stderr ---
stderr-begin
pi-remote: no live master for profile work
stderr-end

note: the command exited non-zero. Nothing is retried: a failure can happen after the remote command already changed something.
```

超时（`timeout_seconds: 1`）：

```
[target: work] status=indeterminate exit=none
--- stdout ---
partial output
--- stderr ---
(empty)
note: the local wait was cancelled after 1s, so the remote command's outcome is unknown - it may still be running. Nothing was started or stopped on your behalf.
```

## `--remote full` 做什么

`read`/`write`/`edit`/`bash` 四个工具换成远端版本，并被 Pi 当成**替换内置同名工具**：模型看到的参数 schema、渲染、prompt snippet 都是真的那一套，差别只在 operations。因此流式文本读取（`offset`/`limit` 只保留要显示的行）、图片读取、二进制字节、edit 的多块匹配/模糊匹配/行尾保留、diff 与 patch、bash 的输出累积与截断、`structuredContent` 都是 Pi 自己的代码在执行。

每个动作都是一个独立的 CLI 子进程，argv 逐项分开、不经本地 shell，路径与文件内容都不拼进 shell 代码：

| 动作 | 远端命令（固定脚本，参数为位置数据） |
|---|---|
| 读前可读性检查 | `sh -c 'if [ -r "$1" ]; ...' pi-remote <绝对路径>` |
| 读（流式/整体/图片） | `sh -c 'exec cat "$1"' pi-remote <绝对路径>` |
| 写（新建/覆写/edit 回写） | `sh -c 'cat > "$1"' pi-remote <绝对路径>`，**内容走 stdin 的原始字节** |
| 建父目录 | `sh -c 'exec mkdir -p "$1"' pi-remote <目录>` |
| bash / `!` / `!!` | `sh -c 'cd "$1" || ...; exec sh -c "$2"' pi-remote <远端 cwd> <命令>` |

- **远端路径是 POSIX 绝对路径**。相对路径从 `--remote-cwd` 解析（`..` 规范化），绝对路径以 `/` 开头；解析全部在扩展里做纯字符串处理，**不用本地 cwd 做字符串替换**，也不猜机器类型。
- **拒绝会指错的路径**：反斜杠、盘符（`C:`）、UNC、`~`、unicode 空格（Windows 路径层会悄悄改写它们）一律直接报错，错误发生在任何进程启动之前。
- **Pi 在 Windows 上会用自己的路径规则改写工具路径**（`/srv/app/x` → `B:\srv\app\x`，`/mnt/c/x` → `C:\x`），所以包装层先把远端绝对路径映射进一个只为传输存在的 token 命名空间（固定盘符 `R:`，本地永不存在、也永不打开），再由 operations 解码回远端路径，并**对照本次请求的那个路径做断言**：任何不是「请求的路径或其父目录」的路径都报错而不是被执行（Windows 路径、被改写变体、别的文件都是如此）。
- **工作目录固定为 `--remote-cwd`**：`bash` 与 `!` 在远端 `cd` 到那里；Pi 传进来的本地 cwd 被忽略。
- **`!` / `!!` 一律拦截**：`user_bash` 返回远端 operations，命令在远端执行。断线、配置错、远端 cwd 不可用时也是失败，不会回落到本地 shell。
- **提示与状态**：`session_start` 后通知栏与 footer 状态键 `silver-remote` 显示 `[full] profile / 远端 cwd`；`before_agent_start` 把系统提示的结构化 `cwd` 换成远端目录，并追加一段声明：代理范围、未代理的本地工具、不重试、不是权限边界/不是沙箱、别名不是固定身份。
- **结果里的目标**：`write`/`edit`/`bash` 的结果末尾追加一行 `[pi-remote full · profile "…" · remote cwd …]`；**`read` 的成功结果就是文件内容本身，不加标记**（避免模型把标记当文件内容），读到的路径就是远端路径。

## full 的错误语义

| 情况 | 行为 |
|---|---|
| `--remote full` 参数不全/不可用（缺 profile、缺或非法 `--remote-cwd`） | **不从 `session_start` 抛错**（Pi 可能吞掉异常，内置工具就会留在原地）：远端工具与 `!` 拦截照旧注册，每次调用都失败并说明原因，footer 标 `failed`，并且 `grep`/`find`/`ls`/`powershell` 一并摘掉 |
| 通道不存在/已断（CLI 退出 `1`，stderr 以 `pi-remote:` 开头） | 工具直接报错，错误里带 CLI 的 stderr（含 `pi-remote start --profile <name>` 提示）；`!` 以非零退出码结束。**不重连、不重试、不读本地** |
| 非零退出 | 原样呈现，并说明「失败不代表没生效」；写类操作不重试 |
| 传输超过本地上限（64 MiB） | 明确报错（不是静默截断），并说明远端可能已成功 |
| Pi 取消 / bash `timeout` | 只取消本地等待：写入一条「远端可能仍在跑」的输出后按 Pi 的标准方式结束，**不声称远端已停** |

没有自动认证、自动 `start`/`stop`、自动重连、写操作自动重试，也没有本地回退路径：所有 operation 都只走 CLI，本地文件 API 从未被调用。

## 两种模式故意没做的事

- **不代理 `grep`/`find`/`ls`**：它们是本地作用域的工具，`full` 下从 active set 摘掉，免得模型以为在搜远端；远端搜索用 `bash`（在远端跑 grep/find）。
- **不代理第三方入口**：MCP server、其它扩展注册的工具、`codemode`、skills 等仍按各自实现工作，可能仍在本机；系统提示里已声明这一点。
- **没有 `browse`**：给它就是明确报错。
- **不是权限边界/不是沙箱**：`full` 只是「哪些接口被代理」，命令以 profile 背后 SSH 账号的全部权限运行；宿主上其它进程、其它工具没有任何隔离。
- **`exec` 档不动本地工具**：`--remote exec` 只多一个 `remote_exec`，`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls` 与 `!` / `!!` 全部照旧在本地。
- **不代替人认证**：扩展永不建连。没有 master 时只会失败并给出 `pi-remote start --profile <name>` 的提示。
- **`remote_exec` 的 stdin 不转发**：需要喂数据就写进命令里（`full` 档的文件内容走 stdin，是另一条路径）。
- **取消/超时不等于远端结束**：只报「不确定」。
