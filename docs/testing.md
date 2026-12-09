# 测试：怎么跑、覆盖什么、什么没验证

## 怎么跑

```powershell
node --test
```

测试产生的临时数据全部在项目内的 `.scratch/`（每个 Node 测试一个唯一子目录，WSL 内核套件一个 `core-suite.XXXXXX`），不写 `%TEMP%`、不写 `~/.ssh`、不写 `%APPDATA%`。

包含七类：

1. **Node 单测**（`test/toml.test.js`、`config.test.js`、`cli.test.js`）：TOML 子集（含无原型字典：`__proto__` 等键只能是自有键）、profile 解析与校验、`persist` 的 ssh 时间格式、`known_hosts` 仅 `start` 必需、命令解析、`wsl.exe` argv 构造、发行版缺失失败、退出码、帮助文本语义。使用可控的假 `spawn`，不启动任何外部程序。
2. **WSL 内核测试**（`test/core.test.js` 跑 `test/core.bash`，149 条断言）：在真实 WSL 里用 PATH 上的 `ssh` 替身（记录 argv、模拟 `ssh -O`）验证：无 TTY 守卫与诊断优先级、`script(1)` 伪终端下的正向 `start`、全部加固选项、`ControlPersist` 透传与非法值（含 `1h30m`/`1d`）、socket 按身份（含发行版）派生、运行目录 0700/属主/符号链接/缺父目录/非 start 不安全目录且不调 ssh、known_hosts 缺失时 `start` 拒绝而 `status`/`stop`/`exec` 仍可用、Windows 路径转换、发行版守卫、`exec` 的字节级 stdin、退出码、stderr、引号拼接、255 的不确定性提示、`exec` 不建连标志、status/stop 各分支、已存在 master 不重复建连。**不发起任何真实 ssh。**
   - 运行目录断言需要真正存得下 `0700` 的文件系统。本机 `/mnt/b` 是开了 `metadata` 的 DrvFS，所以项目内 `.scratch/` 就够用；若挂载不支持 mode，套件以退出码 `3` 报 `# blocked:` 而不降低断言，Node 侧会把该情况显示为 skip 并给出原因。
3. **真实 `wsl.exe` 探针**（`test/wsl-probe.test.js`）：argv 中的空格/引号/制表符/换行/emoji 边界保真、二进制 stdin 与退出码透传、不存在的 `wsl_distribution` 只尝试一次且不回退。无 WSL 时自动 skip。
4. **公开入口子进程黑盒测试**（`test/subprocess.test.js`）：不 import `src/`，用 `node <绝对路径>/bin/pi-remote` 从驱动器根目录（与仓库无关的 cwd）启动真实入口，配置只放在 `.scratch/<唯一>/config.toml` 并用 `PI_REMOTE_CONFIG` 指定；验证 `--help` 不靠 cwd/配置、`exec` 的 argv（空格/引号/制表符）逐项保真、二进制 stdin/stdout 字节往返、stderr 与 stdout 分离、非零退出码透传、`255` 原样返回且不重试。**它替换的是内核**（`PI_REMOTE_CORE_SCRIPT` → `test/fixtures/argv-probe.sh`），所以证明的是 CLI → `wsl.exe` → argv/stdio/退出码这一层，**不发起真实 SSH，也不代表真实远端行为**；ssh 层由内核套件的 `ssh` 替身覆盖。不需要 Python（`docs/usage.md` 里的 Python 示例是文档，不在测试里执行）。无 WSL 时除 `--help` 外自动 skip。
5. **Pi 适配器测试**（`test/pi-adapter.test.js`，17 个断言组）：不靠 Pi、不靠模型。静态检查四个适配器文件只 import 白名单里的模块（`remote-exec.js` → `./cli-transport.js` / `./remote-full.js`；`remote-full.js` → `node:path` / `./cli-transport.js`；`cli-transport.js` → `node:child_process` / `node:os` / `node:url`；`index.js` → Pi 包 / `./remote-exec.js`），**不 import `src/`、只有 `cli-transport.js` 启动进程、没有任何模块直接读写文件**；`package.json` 的 `pi.extensions` 指向入口；`--remote`/`--remote-profile`/`--remote-cwd` 的全部组合（尤其无模式 = 零注册、零调用、零通知；`browse`/`off`/缺 profile/`exec` 给 `--remote-cwd`/`full` 缺或非法 `--remote-cwd` = 报错，`full` 的合法组合正常启用）；启用 `exec` 时**只**多出 `remote_exec` 且不调 `setActiveTools`；argv 精确等于 `node + 绝对路径 bin/pi-remote + exec --profile NAME -- sh -c COMMAND`（含空格/引号/制表符/`$` 的命令仍是单个 argv）；再用**真实 CLI + 现有 `argv-probe.sh` 探针**验证命令与目标确实落到 `--profile <别名>` 与 profile 里解析出的 `--user/--host`（适配器自己没读过配置）、退出码透传、stderr 分离、非零/`255` 只执行一次（探针 marker 出现一次 = 不重试）；超时与取消只报 `indeterminate`（不声称远端结束）、已取消的 turn 一次都不启动；输出界限用**已安装 Pi 真实的 `truncateTail`**（无 Pi 时该例 skip）。无 WSL 时 CLI 黑盒那三个例自动 skip。
6. **`full` 档验收测试**（`test/pi-full.test.js`，16 个断言组）：**真实 Pi 内置工具实现 + 真实 CLI + 真实 `wsl.exe`**，只把 WSL 内核换成 `test/fixtures/fake-remote-kernel.sh`（不建连，直接在 WSL 里执行远端命令）。每个例都造两个同名目录：`.scratch/<唯一>/remote/`（“远端”，只能从 WSL 看到）与 `local/`（本地陷阱，同时是本会话 cwd）。覆盖：路径模型（POSIX 解析、`..` 规范化、拒绝反斜杠/盘符/`~`/unicode 空格、token 路径可逆、跨目录路径被拒）；`read` 读到远端内容、流式 `offset`/`limit`、绝对远端路径、同名的本地文件从未被读；`write` 的 UTF-8/NUL 内容逐字节落到远端且不出现在 argv、本地不创建；`readFile` 返回原始字节（含非法 UTF-8 字节）；`edit` 改远端、保留本地、返回 diff；`bash` 在远端 cwd 执行且本地 cwd 未参与；`!` / `!!` 被拦截且在远端执行；**断线**时 read/write/`!` 全部失败且两边文件未变；**写后才失败**（`FAKE_REMOTE_FAIL_AFTER`）时报告“不知道是否已生效”且不重试；本地路径在本进程启动前就被拒；**`full` 配置错时 fail-closed**（四个工具与 `!` 全部失败、`grep`/`find`/`ls`/`powershell` 被摘、不启动任何进程）；`full` 正常装配（四个工具、通知、footer 状态键 `silver-remote`、系统提示的 cwd 与声明、真实 `read` 仍读远端）；已取消的 turn 一次都不启动。
7. **已安装 Pi 的离线 smoke**（`test/pi-extension-smoke.test.js`）：用 `where.exe pi` / `which pi` 找到机器上真正装着的 Pi（不装、不下载），只跑 `--version`、`-e <本仓库入口> --help` 与 `--mode rpc` + `get_state`（**不发 prompt、不调模型**）。验证：安装的是 1.8.x；`--help` 的输出里出现本扩展注册的 `--remote` / `--remote-profile` / `--remote-cwd`，不加 `-e` 时没有（说明确实来自本仓库）；无模式时 session_start 不报错也不通知；`--remote exec --remote-profile work` 时通知 `remote_exec enabled for profile "work"` 且无 extension error；`browse`/缺 profile/`exec` 带 `--remote-cwd` 时 `extension_error` 消息命中明确报错的文案；**`--remote full --remote-profile work --remote-cwd /srv/app` 在真实 Pi 里正常起动**（通知与 footer 同时出现 profile 与远端 cwd、状态键为 `silver-remote`、无 extension error、启动时不发起任何远端进程），而 **`full` 缺 `--remote-cwd` 时既不抛 `extension_error` 也不声称已启用**（fail-closed：只报错通知 + footer 标 `failed`）。agent 目录、会话目录与 cwd 都隔离在本套件的 `.scratch/<唯一>/` 里（`PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`），并设 `PI_OFFLINE=1`。没有安装 Pi 时全部 skip。

## 手工无网络探针

自动化环境（管道 stdio）无法验证"真实 Windows 终端 → `node bin/pi-remote` → `wsl.exe` → 内核"这条链上的正向 TTY 继承。用 `docs/manual-probe.md` 里的探针验证，它把内核脚本换成 `test/fixtures/tty-probe.sh`，不碰 ssh。

## 未验证项

- 未在真实 Windows 终端里跑过 `node bin/pi-remote start` 的 TTY 继承（见手工探针，探针材料在项目内 `.scratch/manual-probe/`），也没有对任何真实主机做过 SSH 认证/连接测试。
- 「作为子进程调用」的契约是用 Node 写的黑盒测试验收的（argv/字节流/退出码/stderr 分离），`docs/usage.md` 里的 Python 示例没有被执行过（仓库不想引入 Python 运行依赖）；换语言调用的验证就是同一个进程边界，但示例本身属于未执行文档。
- 黑盒测试把 WSL 内核换成了探针脚本，所以它**不能**证明远端命令的真实 stdout/退出码（那是协议层，仍由内核套件的 `ssh` 替身覆盖）；真实主机上的认证、退出码、stderr 仍属未验证。
- 运行目录属主不一致的分支无法在非 root 下自动测试（代码有校验，测试覆盖到权限 700、符号链接、缺父目录、非 start 路径四种）；需要换属主才能验证的那条属于未验证项。
- `wsl.exe` 的 localhost 代理告警**只在本机环境（WSL2 NAT 模式 + Windows 侧配置了 localhost 代理）出现，不是工具行为**，正常环境不会有；CLI 带 `WSL_UTF8=1`，因此它出现时是 UTF-8 中文而不是 UTF-16LE 乱码（`WSL_UTF8` 只改 `wsl.exe` 自己的消息，不影响远端命令的字节流）。工具不做前缀过滤，避免吞掉真正的错误。正常环境（无 localhost 代理）下这段告警本身也属未验证。
- 没有 askpass、没有 key profile、没有自动重连、没有 CI/无人值守用法（与 `docs/design.md` 的非目标一致）——子进程调用也受这条约束：没有人跑 `start`，`exec` 就只会失败。
- **Pi 扩展**：自动化验收到了「Pi 真的加载了本仓库的入口、session_start 里的档位决策与报错/启用、`full` 的四个工具就是 Pi 内置实现 + 远端 operations、每条路径都只落到请求的文件」这一层。**没有**由模型真正发起一次工具调用（那需要模型，本轮不调用任何模型）：工具调用本身是在同一套代码上直接驱动的：调用注册后工具定义的 `execute()`（Pi 自己的实现 + 远端 operations + 真实 `ctx.cwd`），配真实 CLI 与模拟远端内核。`tui` 模式下的通知/状态栏外观、以及 `-p` / `--mode json` 下的行为未验证。
- **`full` 的远端不是真主机**：验收用 `test/fixtures/fake-remote-kernel.sh` 在 WSL 里直接执行远端命令，所以「WSL → ssh → 真实远端」这一段仍然只由内核套件的 `ssh` 替身覆盖；真实主机上的远端 shell 是否真的是 POSIX `sh`、`cat`/`mkdir` 行为、权限错误文案、大文件传输速度均属未验证。
- **`full` 的图片识别靠扩展名**（`.png/.jpg/.jpeg/.gif/.webp/.bmp`）：远端不假设有 `file(1)`，也不为了 sniff 多传一次字节；无扩展名的图片会被当作文本读（Pi 本地版是 sniff magic bytes）。
- **`wsl.exe` 的 localhost 告警会出现在 `bash` 输出里（仅当你的环境命中那个条件）**：告警来自本机（WSL2 NAT 模式 + Windows 侧配置了 localhost 代理），不是工具行为，正常环境不会出现；`full` 的 `bash`/`!` 把 stderr 并入输出（和 Pi 本地 bash 一致），所以它一旦出现就会出现在命令输出里。不做前缀过滤，以免吞掉真正的错误（见 `docs/design.md`）。`read`/`write`/`edit` 不受影响（成功时不看 stderr）。
- **Pi 自己的截断临时文件落在本地**：`bash` 输出被截断时，Pi 会把完整输出写进它自己的临时目录（这是 Pi 的行为，不是本扩展的本地回退）。测试不触发这条路径。
- **token 盘符 `R:`**：`full` 依赖固定盘符 `R:` 作为传输命名空间。若本机真的有 `R:` 盘且其下有同名路径，Pi 的只读探测可能在极端情况下改写路径——那种情况会被“请求路径断言”拒绝并报错，不会读错文件；但换一个已有盘符做验证属于未验证项。
- Pi 扩展只在 1.8.x 上验收过；`pi install`、`/reload` 热重载、多会话并发、`browse` 均未实现或未验证。
- 超时/取消只能证明本地等待被取消，**无法**证明远端命令真的停了（这是故意的不确定性，不是疏漏）。
- `remote_exec` 用 `process.execPath`（也就是跑着 Pi 的那个 node）启动 CLI：如果 Pi 是被编译成单文件二进制的形态运行，`process.execPath` 不是 node，这一条未验证、预期不工作（本轮只验收了常规 node 运行的 Pi）。
