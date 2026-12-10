# 原生后端接入公开 CLI 的行为约定

本页用于接入验收。`f68031c` 的公开入口 `bin/pi-remote` 使用 WSL，`native/` 提供独立的 Windows 原型。现有用户命令见 [用法与调用契约](usage.md)。

| 命令 | 当前 WSL | 当前 native 原型 | 公开 CLI 接入目标 |
|---|---|---|---|
| `start` | 人工认证，通道就绪后返回 | 人工认证，就绪后进入 `watch` | 就绪后返回。只有人工终端可以认证。通过 Node 继承控制台句柄验证密码无回显 |
| `start --persist TIME` | 支持覆盖 profile 的空闲超时 | 仅读取 profile | 支持同义覆盖。运行中的连接保持启动时的设置 |
| `status` | 用退出码表示连接状态 | 缺少命令 | 查询已有连接，活跃返回 0，不可用返回非零 |
| `watch` | 缺少命令 | 展示活动命令和完成事件 | native 单独观察。关窗仅结束观察，`Ctrl+C` 请求断开。WSL 收到此命令时明确提示不支持 |
| `exec -- COMMAND [ARG...]` | 转发 argv、stdin、stdout、stderr 和退出码 | v2 管道逐块转发 stdin、stdout、stderr，显式传递 EOF 和终止状态 | 转发 stdin 直至 EOF，分别传回 stdout 和 stderr 的原始字节。诊断走 stderr，调用方可区分传输不完整与成功完成 |
| `stop` | 请求 master 退出 | 关闭 SSH 后确认断开 | 保留各自的确认语义。连接中断时，调用方不能据此认定远端进程已终止 |

### 原生命名管道边界

单个控制请求的上限是 256 KiB，按 JSON 编码后的字节数计算，包含行尾换行。请求恰好达到上限时必须已包含换行。超过预算的请求在命令开始前被拒绝。该限制只作用于请求头，stdin、stdout 和 stderr 可连续传输多个数据块。

`exec` 和 `watch` 共享 8 个普通连接槽。普通槽全部占用时，新 `exec` 会立即报告忙；`stop` 可以使用同一目标的专用停止管道。两个入口使用相同的 Windows 用户权限和服务端身份检查。停止管道只接受 `stop`，并在持有进程关闭 SSH 后返回确认。

## 配置与分发

接入版本仅对明确指定 `backend = "native"` 的 profile 调用 native。缺省沿用 WSL。未知值、辅助程序缺失或版本不兼容均报错。Node 把所读配置的绝对路径放入 `PI_REMOTE_CONFIG`，并向子进程传入同一个 profile 名。旧 Node CLI 会忽略新字段，使用 native 配置前须核对公开入口的版本。

公开命令保留 `pi-remote`。Windows amd64 发行包在固定的包内位置提供与 Node 版本配套的 `pi-remote-native.exe`，调用时按 argv 启动。用户侧无需安装 Go。

升级 v1 holder 前，请先用启动它的旧 exe 执行 `stop`，再用新 exe 执行 `start`。两版使用独立的管道名称。

## 接入顺序与验收

1. **字节往返。** `TestExecStdinRoundTrip` 用两个独立的 `exec` 客户端，先把含 NUL、非 UTF-8 和换行的内容写到回环 SSH 夹具的内存文件，再读回。分别核对服务器收到的字节与调用方读到的字节。退出码 0 只是其中一个条件。
2. **流和退出状态。** 覆盖空输入、分块大输出、stderr 分离和中途断连。原始流保持字节完整，模型展示层单独限制输出。`255` 可能来自远端命令，也可能表示连接中断，禁止据此自动重试写入。
3. **公开入口。** 在旧 WSL profile 和显式 native profile 上验收路由，再用实际 Windows 终端通过 Node 入口验证密码提示、关窗、`watch` 的 `Ctrl+C` 及停止后的拒绝行为。
4. **MCP。** 前述验收通过后，stdio MCP 通过公开 CLI 调用 `remote_exec`，profile 由用户固定。连接未建立时提示人工运行 `start`。
