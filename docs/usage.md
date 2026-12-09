# 用法与调用契约

CLI 的详细用法：前置条件与配置字段、通道命令、退出码、作为子进程调用时的契约、SSH 加固与范围限制。当前行为以本文件与 `README.md` 为准；历史设计决策见 `docs/design.md`。

## 前置条件

- Windows + WSL2，且 WSL 发行版内有 `ssh`、`sha256sum`、`wslpath`（OpenSSH 客户端）
- Node.js >= 20（不需要安装任何依赖，`package.json` 无 `dependencies`）

## 配置字段与校验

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

CLI 与内核自身都不解析另一侧的配置：CLI 读 Windows 侧的 profile 并把解析结果作为 argv 交给内核，内核只接收已解析的连接参数。

## 通道命令细节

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

## 容易踩错的地方

- **`persist` 是空闲超时，不是硬截止。** 连续使用可以让一条连接活一整天。运行中的 master 改不了它，要改就 `stop` 再 `start`。`status` 只报活/死，不报"还剩多久"（ssh 不提供）。取值用 ssh 自己的时间格式（`30`、`30s`、`1h30m`、`1d`、`2w`，单位大小写均可）或 `yes`/`no`。
- **`exec` 的命令只来自 argv，stdin 永远不作为命令解析。** stdin 原样转发给远端命令，二进制字节不被改写；各参数按 POSIX 单引号拼接后作为一个远端命令字符串发送，因此空格、引号、换行都保真。
- **`exec` 绝不建连。** 它用 `-T -o BatchMode=yes -o ProxyCommand=false -o ControlMaster=no` 复用已有 master；通道不可用就直接失败，不会自动重连、不会弹密码、不会重试。`exec` 返回 `255` 时**不要推断**：它可能是 ssh 没能用上通道（master 可能已经死了，也可能是 ssh 自己失败），也可能是**远端命令自己返回 255**（ssh 原样透传远端退出码，从调用方看两者无法区分）；所以既不能断言 master 已死，也不能断言命令跑过或没跑过，更不要自动重试。提示会给出 `status` 与重新 `start` 的可执行命令。
- **退出码与 stderr 原样透传。** 远端命令非零退出时 CLI 返回同一退出码，stderr 不过滤（若你的环境命中 localhost 代理条件，`wsl.exe` 自己的告警也在其中，无法关闭）。
- `start` 需要 TTY（`[[ -t 0 && -t 1 ]]`），否则打印 `Open start in an interactive terminal.` 并退出 1。这个守卫不是身份鉴别，只是保证密码提示有终端；它先于 `start` 的其他输入检查（如 known_hosts），所以两条诊断不会互相掩盖。
- 退出码约定：`0` 成功，`1` 运行时失败（配置/WSL/ssh/无通道），`2` 用法错误；`exec` 透传远端退出码。`255` 不单独赋予含义——ssh 本地失败和远端命令自己的 `255` 都是它，所以只当作「失败」，不据此判断命令是否执行过（见「作为子进程调用契约」）。`status` 活着返回 `0`，否则非零。

## 作为子进程调用契约

`bin/pi-remote` 是对外公开的调用面：任何能在 Windows 上启动子进程的语言（Python、Node、PowerShell、Go、Rust……）都把它当成一个普通的命令行程序——用 argv 传参、用三个标准流通信、用退出码判断结果。没有 SDK、没有 MCP server、没有全局安装；唯一的常驻物是 `start` 建起的那条 SSH master，由 WSL 内核持有，调用方不需要自己管理。Pi 适配器就是这类调用方中的一个，它不扩大这个接口，只是按同一份契约调用它。

| 项 | 契约 |
|---|---|
| 入口 | `node <检出目录的绝对路径>/bin/pi-remote <command> [options] -- <remote argv...>`。不假定全局安装、`npm link`、PATH 或 cwd：入口与配置都按绝对路径给。 |
| 运行平台 | 仍然是 Windows + WSL2。CLI 通过 `wsl.exe` 调 WSL 内核，不是 Linux/macOS 程序，也不该在 WSL 内部再调用自己。 |
| 配置 | 默认 `<检出目录>/config.toml`（与 `bin/` 同级）；用环境变量 `PI_REMOTE_CONFIG=<绝对路径>` 指向调用方自己的配置。 |
| argv | 逐参数原样转发，不经本地 shell、不拼命令行字符串。需要通配符、管道、重定向等**远端 shell 语法**时必须显式调用远端 shell：`-- sh -c '...'`。 |
| stdin/stdout | 原始字节流。stdin 原样成为远端命令的 stdin（二进制安全、永不作为命令解析）；stdout 只有远端命令的 stdout。 |
| stderr | 独立。远端命令的 stderr、ssh/内核诊断、`wsl.exe` 自己的 localhost 代理告警（仅当环境命中该条件时出现）都在这里；不要把 stderr 并进 stdout 再解析。 |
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

## 权限：不是边界，也不是沙箱

- **暴露哪些接口不等于给了多少权限。** `exec` 与 `full` 都以 SSH 账号的全部权限运行；只读与否只能由远端账号/文件系统决定。宿主上其它进程、其它工具没有任何隔离。
- **只允许密码认证**：`PreferredAuthentications=keyboard-interactive,password`、`PubkeyAuthentication=no`；没有 askpass、没有 key profile。
- **只有人手在交互终端里跑 `start` 能认证。** `start` 的 TTY 守卫（`[[ -t 0 && -t 1 ]]`）只保证密码提示有终端，**不是**调用方身份鉴别或安全边界：任何拿到 TTY 的进程都能通过。
- **不自动重连、不自动重试**：`exec` 与两个扩展档位都只复用已有 master；通道不可用就失败并给出可执行提示（`pi-remote start --profile <name>`）。写类操作尤其不重试——失败不代表没生效。
- **`--remote-profile` 是配置别名，不是固定身份**：profile 指向哪里它就跟到哪里，扩展自己不读 profile，也不缓存解析结果。

## SSH 加固（内核行为）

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

## 发行版选择（不硬编码）

- profile 不写 `wsl_distribution`：用 WSL 当前**默认**发行版（调用 `wsl.exe --exec ...`，不带 `--distribution`）。
- 写了：调用 `wsl.exe --distribution <名字> --exec ...`，并把 `<名字>` 作为 `--expect-distribution` 传给内核；内核比对 `$WSL_DISTRO_NAME`，不一致就拒绝运行。
- **选错就失败，绝不换一个发行版重试**：`wsl.exe` 自身失败（退出码 `4294967295`）时 CLI 报错并提示 `wsl.exe --list --quiet`，只发起一次尝试。
- socket 名字含发行版：`/run/user/<uid>/pi-remote/<sha256(distro|user|host|port) 前 16 位>`。改了 WSL 默认发行版、或 profile 指向别的机器，都会落到另一个 socket，不会误用旧通道。

## 明确的范围之外

- **仅 Windows + WSL2**：CLI 通过 `wsl.exe` 调内核，不是 Linux/macOS 程序，也不该在 WSL 内部再调用自己。
- **没有 `browse` 档**（显式报错）、**没有自动化 agent**、**没有 SDK / MCP server / 发布安装包**。
- **不代理第三方入口**：MCP server、其它扩展注册的工具、`codemode`、skills 等仍按各自实现工作，可能仍在本机。
- **不代理 `grep`/`find`/`ls`**：`full` 下从 active set 摘掉（远端搜索走 `bash`）。
- **没有 CI / 无人值守用法**：没有人跑 `start`，`exec` 就只会失败。
- `wsl.exe` 的 localhost 代理告警**只在你本机环境命中那个条件时才出现**（WSL2 NAT 模式下 Windows 侧配置了 localhost 代理），不是工具行为，正常环境不会有；CLI 启动 `wsl.exe` 时带 `WSL_UTF8=1`，所以它出现时是 UTF-8 中文而不是 UTF-16LE 乱码（该变量只改 `wsl.exe` 自己的消息编码，远端命令的字节流不受影响；你显式设的值优先）。工具不做前缀过滤，避免吞掉真正的错误。
