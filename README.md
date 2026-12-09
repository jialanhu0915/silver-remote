# silver-remote — Windows + WSL 上一条可复用的 SSH 通道（含 Pi 适配器）

状态：**已实现，并通过离线验收**（`node --test`，无网络、无真实主机、不调用模型）。验收边界见文末「未验证项」；本文所有行为都对应仓库里现有的代码与测试。

## 这是什么

- **一个 Windows 侧的命令行工具**，在 WSL 里维持**一条可复用的 SSH master 连接**：`start` 建连并把它留在 WSL 侧，`exec` / `status` / `stop` 复用、查询、关闭它。`exec` 只复用、绝不建连，所以任何能起子进程的生态（Node、Python、PowerShell、Go、Rust……）都能把它当普通命令行程序调用，不需要 SDK、不需要全局安装。
- **Pi 是其中一个适配器**（`adapters/pi/`，要求 Pi >= 1.8.0）：把这条 CLI 接成扩展的两个档位，`exec`（一个远端命令工具）与 `full`（`read`/`write`/`edit`/`bash` 与 `!` / `!!` 作用在远端）。Pi 没装、没启动、没加载扩展时，CLI 与 WSL 内核照旧工作。
- **依赖方向单向**：CLI 与内核不依赖 Pi；扩展只是 CLI 的普通子进程调用方，不 import `src/`、不读 profile、不直接碰 WSL 或 ssh。
- **不是** SDK、不是 MCP server、没有自动化 agent、没有发布安装包、没有常驻服务；唯一的常驻物是 `start` 建起的那条 SSH master，由 WSL 内核持有。

命名：项目名是 `silver-remote`；**对外 CLI 命令名仍是 `pi-remote`**（`bin/pi-remote`、`--help` 文案、所有命令行示例都用它），配置文件命名空间仍是 `pi-remote`（`config.toml`、`PI_REMOTE_CONFIG`）。改名只改项目名，不动这条已公开的命令。

## 组成

```
bin/pi-remote             Windows 入口（node bin/pi-remote ...）
config.example.toml       配置模板（复制成 config.toml 再填；config.toml 不入库）
src/cli.js                命令分发、argv 构造
src/config.js             profile 读取与校验
src/toml.js              受限 TOML 解析（无第三方依赖）
src/wsl.js                wsl.exe 调用与错误映射
wsl/pi-remote-core        WSL bash 内核
adapters/pi/index.js      Pi 扩展入口（package.json 的 pi.extensions 指向它）
adapters/pi/remote-exec.js  --remote 决策、exec 档、remote_exec 工具、session_start 装配（不依赖 Pi，可被 node --test 直接加载）
adapters/pi/remote-full.js  full 档：远端路径模型、Pi 内置工具的 operations、read/write/edit/bash 包装、!/!! 拦截
adapters/pi/cli-transport.js  唯一启动进程的地方：process.execPath + 绝对 bin/pi-remote，stdin/stdout 走原始字节
test/fixtures/fake-remote-kernel.sh  离线「模拟远端」内核（不建连，直接在 WSL 里执行远端命令）
test/                     可复现测试（Node 单测 + WSL 内核测试 + 真实 wsl.exe 探针 + 公开入口黑盒 + Pi 适配器、full 档与已安装 Pi 的离线 smoke）
docs/design.md            设计记录（历史设计决策，当前行为以本 README 为准）
docs/manual-probe.md      自动化无法覆盖的手工无网络探针
```

CLI 与内核自身都不解析另一侧的配置：CLI 读 Windows 侧的 profile 并把解析结果作为 argv 交给内核，内核只接收已解析的连接参数。

## 快速开始

### 前置条件

- Windows + WSL2，且 WSL 发行版内有 `ssh`、`sha256sum`、`wslpath`（OpenSSH 客户端）
- Node.js >= 20（不需要安装任何依赖，`package.json` 无 `dependencies`）

### 配置

`config.toml`，与 `package.json` 同级（可用环境变量 `PI_REMOTE_CONFIG` 指向别的文件）。
文件只读不写，**不存密码**。路径跟着检出目录走，不写用户目录、不依赖当前 cwd。

仓库里只提供 `config.example.toml`；它不会被自动读取，先复制一份再填：

```powershell
Copy-Item ./config.example.toml ./config.toml
```

`config.toml` 已在 `.gitignore` 里，不会被提交。

```toml
default_profile = "work"

[profiles.work]
# wsl_distribution = "Your-Distro"                           # 可选；不写就用 WSL 默认发行版
user = "remote-user"
host = "remote-host"
port = 22                                                  # 可选，默认 22
known_hosts = 'C:\Users\me\.ssh\known_hosts'               # Windows 路径
persist = "30m"                                            # 可选，默认 30m
```

- 字符串用单引号（literal string）时反斜杠保持原样，适合 Windows 路径；用双引号则要写成 `"C:\\Users\\me\\.ssh\\known_hosts"`。
- `known_hosts` 是**Windows 路径**，且只有 `start` 需要它：内核用 `wslpath` 转换后交给 ssh，文件缺失/不可读时 `start` 直接失败，工具**从不写** known_hosts。`status`/`stop`/`exec` 不读也不转换它，所以文件没了也能查看或关闭已经在跑的 master。
- `user`/`host` 不能为空、不能含空白、不能以 `-` 开头（避免被 ssh 当成选项）。
- `default_profile` 与 `--profile` 都没有时：若只定义了一个 profile 就用它，否则报错并列出可选名字。

### 通道命令

```powershell
node bin/pi-remote start  --profile work [--persist 30m]   # 必须在交互终端里运行
node bin/pi-remote status --profile work                   # 0=活着，非零=没有/不应答（通常是 1 或 ssh 的退出码）
node bin/pi-remote exec   --profile work -- COMMAND [ARG...]
node bin/pi-remote stop   --profile work
node bin/pi-remote --help
```

`exec` 例子：

```powershell
node bin/pi-remote exec --profile work -- uname -a
node bin/pi-remote exec --profile work -- ls -l "dir with space"
Get-Content .\payload.bin -AsByteStream | node bin/pi-remote exec --profile work -- cat > out.bin
```

### 容易踩错的地方

- **`persist` 是空闲超时，不是硬截止。** 连续使用可以让一条连接活一整天。运行中的 master 改不了它，要改就 `stop` 再 `start`。`status` 只报活/死，不报"还剩多久"（ssh 不提供）。取值用 ssh 自己的时间格式（`30`、`30s`、`1h30m`、`1d`、`2w`，单位大小写均可）或 `yes`/`no`。
- **`exec` 的命令只来自 argv，stdin 永远不作为命令解析。** stdin 原样转发给远端命令，二进制字节不被改写；各参数按 POSIX 单引号拼接后作为一个远端命令字符串发送，因此空格、引号、换行都保真。
- **`exec` 绝不建连。** 它用 `-T -o BatchMode=yes -o ProxyCommand=false -o ControlMaster=no` 复用已有 master；通道不可用就直接失败，不会自动重连、不会弹密码、不会重试。`exec` 返回 `255` 时**不要推断**：它可能是 ssh 没能用上通道（master 可能已经死了，也可能是 ssh 自己失败），也可能是**远端命令自己返回 255**（ssh 原样透传远端退出码，从调用方看两者无法区分）；所以既不能断言 master 已死，也不能断言命令跑过或没跑过，更不要自动重试。提示会给出 `status` 与重新 `start` 的可执行命令。
- **退出码与 stderr 原样透传。** 远端命令非零退出时 CLI 返回同一退出码，stderr 不过滤（`wsl.exe` 自己的 localhost 告警也在其中，无法关闭）。
- `start` 需要 TTY（`[[ -t 0 && -t 1 ]]`），否则打印 `Open start in an interactive terminal.` 并退出 1。这个守卫不是身份鉴别，只是保证密码提示有终端；它先于 `start` 的其他输入检查（如 known_hosts），所以两条诊断不会互相掩盖。
- 退出码约定：`0` 成功，`1` 运行时失败（配置/WSL/ssh/无通道），`2` 用法错误；`exec` 透传远端退出码。`255` 不单独赋予含义——ssh 本地失败和远端命令自己的 `255` 都是它，所以只当作「失败」，不据此判断命令是否执行过（见「作为子进程调用契约」）。`status` 活着返回 `0`，否则非零。

### 在 Pi 里使用（exec 与 full）

```powershell
# 开发/试用：-e 指向本仓库里的入口，用绝对路径
pi -e C:\src\silver-remote\adapters\pi\index.js --remote exec --remote-profile work
pi -e C:\src\silver-remote\adapters\pi\index.js --remote full --remote-profile work --remote-cwd /srv/app
```

`package.json` 的 `pi.extensions` 已声明 `./adapters/pi/index.js`，所以这个包本身就是一个 Pi 包（`pi install` 不在本轮范围：目前只支持 `-e` 直接加载）。两档都由使用者每次显式指定，细节、档位矩阵与错误语义见「Pi 适配器：两种模式」。

## 作为子进程调用契约

`bin/pi-remote` 是对外公开的调用面：任何能在 Windows 上启动子进程的语言（Python、Node、PowerShell、Go、Rust……）都把它当成一个普通的命令行程序——用 argv 传参、用三个标准流通信、用退出码判断结果。没有 SDK、没有 MCP server、没有全局安装；唯一的常驻物是 `start` 建起的那条 SSH master，由 WSL 内核持有，调用方不需要自己管理。Pi 适配器就是这类调用方中的一个，它不扩大这个接口，只是按同一份契约调用它。

| 项 | 契约 |
|---|---|
| 入口 | `node <检出目录的绝对路径>/bin/pi-remote <command> [options] -- <remote argv...>`。不假定全局安装、`npm link`、PATH 或 cwd：入口与配置都按绝对路径给。 |
| 运行平台 | 仍然是 Windows + WSL2。CLI 通过 `wsl.exe` 调 WSL 内核，不是 Linux/macOS 程序，也不该在 WSL 内部再调用自己。 |
| 配置 | 默认 `<检出目录>/config.toml`（与 `bin/` 同级）；用环境变量 `PI_REMOTE_CONFIG=<绝对路径>` 指向调用方自己的配置。 |
| argv | 逐参数原样转发，不经本地 shell、不拼命令行字符串。需要通配符、管道、重定向等**远端 shell 语法**时必须显式调用远端 shell：`-- sh -c '...'`。 |
| stdin/stdout | 原始字节流。stdin 原样成为远端命令的 stdin（二进制安全、永不作为命令解析）；stdout 只有远端命令的 stdout。 |
| stderr | 独立。远端命令的 stderr、ssh/内核诊断、`wsl.exe` 自己的 localhost 告警都在这里；不要把 stderr 并进 stdout 再解析。 |
| 退出码 | `0` 成功，`2` 用法错误，`1` 运行时失败（配置/WSL 自身失败/无通道）；`exec` 透传远端命令的退出码。 |
| 认证 | 只有人手在交互终端里跑 `start` 能认证。子进程只做复用：`exec`/`status`/`stop` 永不弹密码、永不建连、永不自动重试。 |
| 存活判断 | 只看退出码，不解析输出文字：`status` 为 `0` 表示 master 活着，非零表示没有/不应答；`stop` 为 `0` 表示已发出退出请求。 |
| persist | `start --persist 5m` 这类短空闲超时适合「调用方跑一阵、空闲后自然过期」；运行中的 master 改不了，要改就 `stop` 再 `start`。 |
| 255 | 含义不唯一：可能是 ssh 没能用上通道，也可能是远端命令自己返回 `255`（ssh 原样透传远端退出码，调用方无法区分）。因此**不推断命令是否执行过，也不自动重试**；要不要重试由调用方决定。 |

### Python subprocess 示例

下面这段代码只做说明，本仓库不依赖 Python、也不执行它（等价的调用形状由 `test/subprocess.test.js` 用 Node 覆盖）。把两个绝对路径换成自己的检出位置即可；示例假设仓库根目录是 `C:\src\silver-remote`。

```python
import os
import subprocess

NODE = r"C:\Program Files\nodejs\node.exe"        # 或 PATH 上的 node
CLI = r"C:\src\silver-remote\bin\pi-remote"       # 绝对路径：与 cwd 无关
CONFIG = r"C:\src\my-tool\pi-remote.toml"            # 调用方自己的 profile

# 用 PI_REMOTE_CONFIG 指向自己的配置，不依赖默认的检出目录
env = dict(os.environ, PI_REMOTE_CONFIG=CONFIG)

# 一条命令：argv 逐项转发。不要用 shell=True——那会重新引入本地引号问题；
# 要远端 shell 语法就显式传 sh -c。
proc = subprocess.run(
    [NODE, CLI, "exec", "--profile", "work", "--", "cat", "logs/app.log"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,          # 诊断只在这里
    env=env,
    check=False,
)
if proc.returncode != 0:
    raise SystemExit(
        f"pi-remote exec failed ({proc.returncode}): "
        + proc.stderr.decode(errors="replace")
    )
log_bytes = proc.stdout              # 只有远端命令的 stdout

# 二进制安全：stdin/stdout 都是字节，原样往返
payload = b"\x00\x01\xffbinary\n"
echo = subprocess.run(
    [NODE, CLI, "exec", "--profile", "work", "--", "cat"],
    input=payload,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    env=env,
    check=False,
)
assert echo.returncode == 0
assert echo.stdout == payload

# 管道/重定向属于远端 shell：显式交给 sh -c，argv 自己不被 shell 解释
subprocess.run(
    [NODE, CLI, "exec", "--profile", "work", "--",
     "sh", "-c", "cd /srv/app && tar -cf - logs | wc -c"],
    env=env,
    check=False,
)

# 只看退出码判断存活，不解析 "master running" 之类的文字
alive = subprocess.run(
    [NODE, CLI, "status", "--profile", "work"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    env=env,
).returncode == 0
```

`start` 必须先由人在交互终端里跑一次（密码提示需要 TTY），例如用短 persist：

```powershell
node C:\src\silver-remote\bin\pi-remote start --profile work --persist 5m
```

`persist` 是空闲超时：`5m` 表示空闲 5 分钟后通道自然消失，调用方不需要（也不应该）替它重连。`exec` 在通道不可用时直接失败并给出 `status` / `start` 的提示，不会自己修。

## Pi 适配器：两种模式

把上面这条 CLI 接进 Pi 的形态。要求 Pi >= 1.8.0（本项目在 1.8.0 上验收）；**仓库里没有 Pi 相关依赖**，不需要 `npm install`，不装 SDK，不往全局写配置。

### 开关与档位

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

### `remote_exec` 做什么

- 参数只有 `command`（远端 shell 命令，在远端以 `sh -c <command>` 执行）和可选的 `timeout_seconds`（默认 300）。**没有**指定目标/主机/账号的参数。
- 每次调用都是一个独立子进程，argv 逐项分开、不经本地 shell：
  `<node> <检出目录的绝对路径>/bin/pi-remote exec --profile <name> -- sh -c <command>`
- **只复用**已经存在的 master：不 `start`、不 `stop`、不重连、不重试。通道没了就是失败，提示人去交互终端跑 `pi-remote start`。
- stdout 与 stderr 分开返回，各自截断到**末 2000 行 / 50KB**（复用 Pi 自带的 `truncateTail`）。
- 返回文本第一行固定是状态与目标别名：`[target: <name>] status=<ok|failed|indeterminate> exit=<code|none>`；只写别名，不写账号、地址或端口。
- Pi 的取消信号与 `timeout_seconds` **只取消本地等待**：结果标为 `indeterminate` 并说明远端命令去向未知（可能仍在跑），不会声称已经终止。
- 非零退出、`255`、以及 CLI 自身的运行时失败（退出码 `1`）都原样呈现并附说明：要不要重试由人决定，扩展不猜。

### 实际返回文本

这些是从真实 CLI（内核换成 `test/fixtures/argv-probe.sh`）跑出来的，只省略了 `wsl.exe` 那段 localhost 告警：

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

### `--remote full` 做什么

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

### full 的错误语义

| 情况 | 行为 |
|---|---|
| `--remote full` 参数不全/不可用（缺 profile、缺或非法 `--remote-cwd`） | **不从 `session_start` 抛错**（Pi 可能吞掉异常，内置工具就会留在原地）：远端工具与 `!` 拦截照旧注册，每次调用都失败并说明原因，footer 标 `failed`，并且 `grep`/`find`/`ls`/`powershell` 一并摘掉 |
| 通道不存在/已断（CLI 退出 `1`，stderr 以 `pi-remote:` 开头） | 工具直接报错，错误里带 CLI 的 stderr（含 `pi-remote start --profile <name>` 提示）；`!` 以非零退出码结束。**不重连、不重试、不读本地** |
| 非零退出 | 原样呈现，并说明「失败不代表没生效」；写类操作不重试 |
| 传输超过本地上限（64 MiB） | 明确报错（不是静默截断），并说明远端可能已成功 |
| Pi 取消 / bash `timeout` | 只取消本地等待：写入一条「远端可能仍在跑」的输出后按 Pi 的标准方式结束，**不声称远端已停** |

没有自动认证、自动 `start`/`stop`、自动重连、写操作自动重试，也没有本地回退路径：所有 operation 都只走 CLI，本地文件 API 从未被调用。

### 两种模式故意没做的事

- **不代理 `grep`/`find`/`ls`**：它们是本地作用域的工具，`full` 下从 active set 摘掉，免得模型以为在搜远端；远端搜索用 `bash`（在远端跑 grep/find）。
- **不代理第三方入口**：MCP server、其它扩展注册的工具、`codemode`、skills 等仍按各自实现工作，可能仍在本机；系统提示里已声明这一点。
- **没有 `browse`**：给它就是明确报错。
- **不是权限边界/不是沙箱**：`full` 只是「哪些接口被代理」，命令以 profile 背后 SSH 账号的全部权限运行；宿主上其它进程、其它工具没有任何隔离。
- **`exec` 档不动本地工具**：`--remote exec` 只多一个 `remote_exec`，`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls` 与 `!` / `!!` 全部照旧在本地。
- **不代替人认证**：扩展永不建连。没有 master 时只会失败并给出 `pi-remote start --profile <name>` 的提示。
- **`remote_exec` 的 stdin 不转发**：需要喂数据就写进命令里（`full` 档的文件内容走 stdin，是另一条路径）。
- **取消/超时不等于远端结束**：只报「不确定」。

## 安全与限制

### 权限：不是边界，也不是沙箱

- **暴露哪些接口不等于给了多少权限。** `exec` 与 `full` 都以 SSH 账号的全部权限运行；只读与否只能由远端账号/文件系统决定。宿主上其它进程、其它工具没有任何隔离。
- **只允许密码认证**：`PreferredAuthentications=keyboard-interactive,password`、`PubkeyAuthentication=no`；没有 askpass、没有 key profile。
- **只有人手在交互终端里跑 `start` 能认证。** `start` 的 TTY 守卫（`[[ -t 0 && -t 1 ]]`）只保证密码提示有终端，**不是**调用方身份鉴别或安全边界：任何拿到 TTY 的进程都能通过。
- **不自动重连、不自动重试**：`exec` 与两个扩展档位都只复用已有 master；通道不可用就失败并给出可执行提示（`pi-remote start --profile <name>`）。写类操作尤其不重试——失败不代表没生效。
- **`--remote-profile` 是配置别名，不是固定身份**：profile 指向哪里它就跟到哪里，扩展自己不读 profile，也不缓存解析结果。

### SSH 加固（内核行为）

| 项 | 取值 |
|---|---|
| 运行目录 | `/run/user/<uid>/pi-remote`，必须 `0700`、属主是当前 uid、不是符号链接；不满足就失败（不自动修）。**每条命令在接触 socket 前都验证它**（status/stop/exec 同样），但**只有 `start` 会创建目录** |
| umask | `077`（socket 等产物默认收紧） |
| 配置隔离 | `-F /dev/null`，不读 `~/.ssh/config` |
| 转发 | `ForwardAgent=no` `ForwardX11=no` `ForwardX11Trusted=no` `ClearAllForwardings=yes` |
| 主机密钥 | `StrictHostKeyChecking=yes`、`UpdateHostKeys=no`；`UserKnownHostsFile="<Windows known_hosts 的 WSL 路径>"` 只加在 `start` 上（只有建连才验证主机密钥，复用不读该文件） |
| 认证 | 只允许 `PreferredAuthentications=keyboard-interactive,password`，`PubkeyAuthentication=no` |
| 复用 | `start` 用 `-M -N -f -o ControlPersist=<persist>`；`exec` 用 `-T -o BatchMode=yes -o ProxyCommand=false -o ControlMaster=no` |
| 断线 | `ServerAliveInterval=45`、`ServerAliveCountMax=3` |

### 发行版选择（不硬编码）

- profile 不写 `wsl_distribution`：用 WSL 当前**默认**发行版（调用 `wsl.exe --exec ...`，不带 `--distribution`）。
- 写了：调用 `wsl.exe --distribution <名字> --exec ...`，并把 `<名字>` 作为 `--expect-distribution` 传给内核；内核比对 `$WSL_DISTRO_NAME`，不一致就拒绝运行。
- **选错就失败，绝不换一个发行版重试**：`wsl.exe` 自身失败（退出码 `4294967295`）时 CLI 报错并提示 `wsl.exe --list --quiet`，只发起一次尝试。
- socket 名字含发行版：`/run/user/<uid>/pi-remote/<sha256(distro|user|host|port) 前 16 位>`。改了 WSL 默认发行版、或 profile 指向别的机器，都会落到另一个 socket，不会误用旧通道。

### 明确的范围之外

- **仅 Windows + WSL2**：CLI 通过 `wsl.exe` 调内核，不是 Linux/macOS 程序，也不该在 WSL 内部再调用自己。
- **没有 `browse` 档**（显式报错）、**没有自动化 agent**、**没有 SDK / MCP server / 发布安装包**。
- **不代理第三方入口**：MCP server、其它扩展注册的工具、`codemode`、skills 等仍按各自实现工作，可能仍在本机。
- **不代理 `grep`/`find`/`ls`**：`full` 下从 active set 摘掉（远端搜索走 `bash`）。
- **没有 CI / 无人值守用法**：没有人跑 `start`，`exec` 就只会失败。
- `wsl.exe` 每次调用都会往 stderr 打一段 localhost 代理告警（UTF-16、无法关闭）；工具不做前缀过滤，避免吞掉真正的错误。

## 测试怎么跑

```powershell
node --test
```

测试产生的临时数据全部在项目内的 `.scratch/`（每个 Node 测试一个唯一子目录，WSL 内核套件一个 `core-suite.XXXXXX`），不写 `%TEMP%`、不写 `~/.ssh`、不写 `%APPDATA%`。

包含七类：

1. **Node 单测**（`test/toml.test.js`、`config.test.js`、`cli.test.js`）：TOML 子集（含无原型字典：`__proto__` 等键只能是自有键）、profile 解析与校验、`persist` 的 ssh 时间格式、`known_hosts` 仅 `start` 必需、命令解析、`wsl.exe` argv 构造、发行版缺失失败、退出码、帮助文本语义。使用可控的假 `spawn`，不启动任何外部程序。
2. **WSL 内核测试**（`test/core.test.js` 跑 `test/core.bash`，149 条断言）：在真实 WSL 里用 PATH 上的 `ssh` 替身（记录 argv、模拟 `ssh -O`）验证：无 TTY 守卫与诊断优先级、`script(1)` 伪终端下的正向 `start`、全部加固选项、`ControlPersist` 透传与非法值（含 `1h30m`/`1d`）、socket 按身份（含发行版）派生、运行目录 0700/属主/符号链接/缺父目录/非 start 不安全目录且不调 ssh、known_hosts 缺失时 `start` 拒绝而 `status`/`stop`/`exec` 仍可用、Windows 路径转换、发行版守卫、`exec` 的字节级 stdin、退出码、stderr、引号拼接、255 的不确定性提示、`exec` 不建连标志、status/stop 各分支、已存在 master 不重复建连。**不发起任何真实 ssh。**
   - 运行目录断言需要真正存得下 `0700` 的文件系统。本机 `/mnt/b` 是开了 `metadata` 的 DrvFS，所以项目内 `.scratch/` 就够用；若挂载不支持 mode，套件以退出码 `3` 报 `# blocked:` 而不降低断言，Node 侧会把该情况显示为 skip 并给出原因。
3. **真实 `wsl.exe` 探针**（`test/wsl-probe.test.js`）：argv 中的空格/引号/制表符/换行/emoji 边界保真、二进制 stdin 与退出码透传、不存在的 `wsl_distribution` 只尝试一次且不回退。无 WSL 时自动 skip。
4. **公开入口子进程黑盒测试**（`test/subprocess.test.js`）：不 import `src/`，用 `node <绝对路径>/bin/pi-remote` 从驱动器根目录（与仓库无关的 cwd）启动真实入口，配置只放在 `.scratch/<唯一>/config.toml` 并用 `PI_REMOTE_CONFIG` 指定；验证 `--help` 不靠 cwd/配置、`exec` 的 argv（空格/引号/制表符）逐项保真、二进制 stdin/stdout 字节往返、stderr 与 stdout 分离、非零退出码透传、`255` 原样返回且不重试。**它替换的是内核**（`PI_REMOTE_CORE_SCRIPT` → `test/fixtures/argv-probe.sh`），所以证明的是 CLI → `wsl.exe` → argv/stdio/退出码这一层，**不发起真实 SSH，也不代表真实远端行为**；ssh 层由内核套件的 `ssh` 替身覆盖。不需要 Python（本 README 的 Python 示例是文档，不在测试里执行）。无 WSL 时除 `--help` 外自动 skip。
5. **Pi 适配器测试**（`test/pi-adapter.test.js`，17 个断言组）：不靠 Pi、不靠模型。静态检查四个适配器文件只 import 白名单里的模块（`remote-exec.js` → `./cli-transport.js` / `./remote-full.js`；`remote-full.js` → `node:path` / `./cli-transport.js`；`cli-transport.js` → `node:child_process` / `node:os` / `node:url`；`index.js` → Pi 包 / `./remote-exec.js`），**不 import `src/`、只有 `cli-transport.js` 启动进程、没有任何模块直接读写文件**；`package.json` 的 `pi.extensions` 指向入口；`--remote`/`--remote-profile`/`--remote-cwd` 的全部组合（尤其无模式 = 零注册、零调用、零通知；`browse`/`off`/缺 profile/`exec` 给 `--remote-cwd`/`full` 缺或非法 `--remote-cwd` = 报错，`full` 的合法组合正常启用）；启用 `exec` 时**只**多出 `remote_exec` 且不调 `setActiveTools`；argv 精确等于 `node + 绝对路径 bin/pi-remote + exec --profile NAME -- sh -c COMMAND`（含空格/引号/制表符/`$` 的命令仍是单个 argv）；再用**真实 CLI + 现有 `argv-probe.sh` 探针**验证命令与目标确实落到 `--profile <别名>` 与 profile 里解析出的 `--user/--host`（适配器自己没读过配置）、退出码透传、stderr 分离、非零/`255` 只执行一次（探针 marker 出现一次 = 不重试）；超时与取消只报 `indeterminate`（不声称远端结束）、已取消的 turn 一次都不启动；输出界限用**已安装 Pi 真实的 `truncateTail`**（无 Pi 时该例 skip）。无 WSL 时 CLI 黑盒那三个例自动 skip。
6. **`full` 档验收测试**（`test/pi-full.test.js`，16 个断言组）：**真实 Pi 内置工具实现 + 真实 CLI + 真实 `wsl.exe`**，只把 WSL 内核换成 `test/fixtures/fake-remote-kernel.sh`（不建连，直接在 WSL 里执行远端命令）。每个例都造两个同名目录：`.scratch/<唯一>/remote/`（“远端”，只能从 WSL 看到）与 `local/`（本地陷阱，同时是本会话 cwd）。覆盖：路径模型（POSIX 解析、`..` 规范化、拒绝反斜杠/盘符/`~`/unicode 空格、token 路径可逆、跨目录路径被拒）；`read` 读到远端内容、流式 `offset`/`limit`、绝对远端路径、同名的本地文件从未被读；`write` 的 UTF-8/NUL 内容逐字节落到远端且不出现在 argv、本地不创建；`readFile` 返回原始字节（含非法 UTF-8 字节）；`edit` 改远端、保留本地、返回 diff；`bash` 在远端 cwd 执行且本地 cwd 未参与；`!` / `!!` 被拦截且在远端执行；**断线**时 read/write/`!` 全部失败且两边文件未变；**写后才失败**（`FAKE_REMOTE_FAIL_AFTER`）时报告“不知道是否已生效”且不重试；本地路径在本进程启动前就被拒；**`full` 配置错时 fail-closed**（四个工具与 `!` 全部失败、`grep`/`find`/`ls`/`powershell` 被摘、不启动任何进程）；`full` 正常装配（四个工具、通知、footer 状态键 `silver-remote`、系统提示的 cwd 与声明、真实 `read` 仍读远端）；已取消的 turn 一次都不启动。
7. **已安装 Pi 的离线 smoke**（`test/pi-extension-smoke.test.js`）：用 `where.exe pi` / `which pi` 找到机器上真正装着的 Pi（不装、不下载），只跑 `--version`、`-e <本仓库入口> --help` 与 `--mode rpc` + `get_state`（**不发 prompt、不调模型**）。验证：安装的是 1.8.x；`--help` 的输出里出现本扩展注册的 `--remote` / `--remote-profile` / `--remote-cwd`，不加 `-e` 时没有（说明确实来自本仓库）；无模式时 session_start 不报错也不通知；`--remote exec --remote-profile work` 时通知 `remote_exec enabled for profile "work"` 且无 extension error；`browse`/缺 profile/`exec` 带 `--remote-cwd` 时 `extension_error` 消息命中明确报错的文案；**`--remote full --remote-profile work --remote-cwd /srv/app` 在真实 Pi 里正常起动**（通知与 footer 同时出现 profile 与远端 cwd、状态键为 `silver-remote`、无 extension error、启动时不发起任何远端进程），而 **`full` 缺 `--remote-cwd` 时既不抛 `extension_error` 也不声称已启用**（fail-closed：只报错通知 + footer 标 `failed`）。agent 目录、会话目录与 cwd 都隔离在本套件的 `.scratch/<唯一>/` 里（`PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`），并设 `PI_OFFLINE=1`。没有安装 Pi 时全部 skip。

### 手工无网络探针

自动化环境（管道 stdio）无法验证"真实 Windows 终端 → `node bin/pi-remote` → `wsl.exe` → 内核"这条链上的正向 TTY 继承。用 `docs/manual-probe.md` 里的探针验证，它把内核脚本换成 `test/fixtures/tty-probe.sh`，不碰 ssh。

## 未验证项

- 未在真实 Windows 终端里跑过 `node bin/pi-remote start` 的 TTY 继承（见手工探针，探针材料在项目内 `.scratch/manual-probe/`），也没有对任何真实主机做过 SSH 认证/连接测试。
- 「作为子进程调用」的契约是用 Node 写的黑盒测试验收的（argv/字节流/退出码/stderr 分离），本 README 里的 Python 示例没有被执行过（仓库不想引入 Python 运行依赖）；换语言调用的验证就是同一个进程边界，但示例本身属于未执行文档。
- 黑盒测试把 WSL 内核换成了探针脚本，所以它**不能**证明远端命令的真实 stdout/退出码（那是协议层，仍由内核套件的 `ssh` 替身覆盖）；真实主机上的认证、退出码、stderr 仍属未验证。
- 运行目录属主不一致的分支无法在非 root 下自动测试（代码有校验，测试覆盖到权限 700、符号链接、缺父目录、非 start 路径四种）；需要换属主才能验证的那条属于未验证项。
- `wsl.exe` 每次调用都会往 stderr 打一段 localhost 代理告警（UTF-16、无法关闭）；工具不做前缀过滤，避免吞掉真正的错误。
- 没有 askpass、没有 key profile、没有自动重连、没有 CI/无人值守用法（与 `docs/design.md` 的非目标一致）——子进程调用也受这条约束：没有人跑 `start`，`exec` 就只会失败。
- **Pi 扩展**：自动化验收到了「Pi 真的加载了本仓库的入口、session_start 里的档位决策与报错/启用、`full` 的四个工具就是 Pi 内置实现 + 远端 operations、每条路径都只落到请求的文件」这一层。**没有**由模型真正发起一次工具调用（那需要模型，本轮不调用任何模型）：工具调用本身是在同一套代码上直接驱动的：调用注册后工具定义的 `execute()`（Pi 自己的实现 + 远端 operations + 真实 `ctx.cwd`），配真实 CLI 与模拟远端内核。`tui` 模式下的通知/状态栏外观、以及 `-p` / `--mode json` 下的行为未验证。
- **`full` 的远端不是真主机**：验收用 `test/fixtures/fake-remote-kernel.sh` 在 WSL 里直接执行远端命令，所以「WSL → ssh → 真实远端」这一段仍然只由内核套件的 `ssh` 替身覆盖；真实主机上的远端 shell 是否真的是 POSIX `sh`、`cat`/`mkdir` 行为、权限错误文案、大文件传输速度均属未验证。
- **`full` 的图片识别靠扩展名**（`.png/.jpg/.jpeg/.gif/.webp/.bmp`）：远端不假设有 `file(1)`，也不为了 sniff 多传一次字节；无扩展名的图片会被当作文本读（Pi 本地版是 sniff magic bytes）。
- **`wsl.exe` 的 localhost 告警会出现在 `bash` 输出里**：每次 `wsl.exe` 调用都往 stderr 打一段 UTF-16 告警且无法关闭；`full` 的 `bash`/`!` 把 stderr 并入输出（和 Pi 本地 bash 一致），所以那段告警会出现在命令输出里。不做前缀过滤，以免吞掉真正的错误（见 `docs/design.md`）。`read`/`write`/`edit` 不受影响（成功时不看 stderr）。
- **Pi 自己的截断临时文件落在本地**：`bash` 输出被截断时，Pi 会把完整输出写进它自己的临时目录（这是 Pi 的行为，不是本扩展的本地回退）。测试不触发这条路径。
- **token 盘符 `R:`**：`full` 依赖固定盘符 `R:` 作为传输命名空间。若本机真的有 `R:` 盘且其下有同名路径，Pi 的只读探测可能在极端情况下改写路径——那种情况会被“请求路径断言”拒绝并报错，不会读错文件；但换一个已有盘符做验证属于未验证项。
- Pi 扩展只在 1.8.x 上验收过；`pi install`、`/reload` 热重载、多会话并发、`browse` 均未实现或未验证。
- 超时/取消只能证明本地等待被取消，**无法**证明远端命令真的停了（这是故意的不确定性，不是疏漏）。
- `remote_exec` 用 `process.execPath`（也就是跑着 Pi 的那个 node）启动 CLI：如果 Pi 是被编译成单文件二进制的形态运行，`process.execPath` 不是 node，这一条未验证、预期不工作（本轮只验收了常规 node 运行的 Pi）。
