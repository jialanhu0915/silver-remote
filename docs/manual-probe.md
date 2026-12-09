# 手工无网络探针

自动化测试（`node --test`）用管道代替终端，因此**无法**证明"真实 Windows 终端 → `node bin/pi-remote` → `wsl.exe` → 内核"这条链上 stdin/stdout 仍是 TTY。这段必须人工跑一次。

下面所有探针都**不发起任何 SSH 连接**：内核脚本被替换成 `test/fixtures/tty-probe.sh`（只打印 TTY 状态和收到的参数）。探针材料全部放在项目内的 `.scratch/manual-probe/`，通过 `PI_REMOTE_CONFIG` 指向那里，不写 `%APPDATA%`、不写 `~/.ssh`。

## 0. 准备探针用的 profile（项目内）

在 Windows 终端里，仓库根目录下执行：

```powershell
New-Item -ItemType Directory -Force .scratch\manual-probe | Out-Null
'probe-host.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPLACEHOLDERONLY' |
  Set-Content -Encoding ascii .scratch\manual-probe\known_hosts
@'
default_profile = "probe"

[profiles.probe]
user = "probe-user"
host = "probe-host.invalid"
port = 2222
known_hosts = 'PROBE_KNOWN_HOSTS'
'@.Replace('PROBE_KNOWN_HOSTS', (Resolve-Path .scratch\manual-probe\known_hosts).Path) |
  Set-Content -Encoding utf8 .scratch\manual-probe\config.toml

$env:PI_REMOTE_CONFIG = (Resolve-Path .scratch\manual-probe\config.toml).Path
$env:PI_REMOTE_CORE_SCRIPT = (Resolve-Path test\fixtures\tty-probe.sh).Path
```

（`known_hosts` 只是占位文件：探针不读它，真实内核也只在 `start` 时读。占位符在 TOML **literal string**（单引号）里，所以 Windows 路径的反斜杠原样保留，不用转义。）

## 1. 正向 TTY（在 Windows Terminal / PowerShell 窗口里手工执行）

```powershell
node bin/pi-remote start --profile probe
```

期望输出两行，且第一行是 `TTY-OK`：

```
TTY-OK stdin=tty stdout=tty
profile=probe user=probe-user host=probe-host.invalid port=2222 known_hosts=B:\...\.scratch\manual-probe\known_hosts persist=30m expect_distribution=<wsl default>
```

这一步同时验证了：profile → argv 的传递、参数里的空格/反斜杠没有丢、`persist` 与发行版字段按预期落到内核参数里、以及 Node CLI 经 `wsl.exe` 继承了交互终端。

## 2. 反向 TTY（同一窗口，重定向 stdio）

```powershell
Start-Process -NoNewWindow -Wait node `
  -ArgumentList 'bin/pi-remote','start','--profile','probe' `
  -RedirectStandardOutput .scratch\manual-probe\out.txt `
  -RedirectStandardError .scratch\manual-probe\err.txt
Get-Content .scratch\manual-probe\out.txt
```

期望第一行是 `TTY-NO`。真实内核在此情况下会打印 `Open start in an interactive terminal.` 并退出 1（这条分支已被自动化测试覆盖）。

## 3. 清理

```powershell
Remove-Item Env:PI_REMOTE_CONFIG
Remove-Item Env:PI_REMOTE_CORE_SCRIPT
Remove-Item -Recurse -Force .scratch\manual-probe
```

## 4. 仍未覆盖的部分（需要真实主机，不在本阶段验收范围内）

- 真实密码认证、密码错误、Ctrl+C 取消
- 真实主机的 host key 校验失败提示
- 真实远端命令的退出码/stderr（协议层已被替身和 `wsl.exe` 探针覆盖，认证层没有）
