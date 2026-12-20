# Windows Codex CLI 运行时启动器

当 Microsoft Store 桌面版把 `node_repl` 或 `cua_repl` 的启动路径写到 `WindowsApps` 时，npm 版 Codex CLI 可能在启动这两个服务时报告 `Access is denied (os error 5)`。这个启动器让 PowerShell、命令提示符和 T3 Code 共用同一个 `codex` 入口，继续使用原有的账号、配置和插件。

## 工作方式

1. 从 `CODEX_HOME`（默认 `%USERPROFILE%\.codex`）读取 `config.toml`。只有当 `node_repl` 指向可识别的商店安装目录时，启动器才尝试替换运行时路径。
2. 按文件内容匹配 `%LOCALAPPDATA%\OpenAI\Codex` 下已有的运行时和辅助程序。找不到匹配副本时，从可读取的桌面安装包复制到 `%LOCALAPPDATA%\Codex-CLI-Runtime\cache`，校验后再使用。
3. 读取当前版本的 `unified-computer-use` 插件清单，保留浏览器访问要求、工具列表和动态连接参数。启动器通过 `-c` 把覆盖项传给本次 CLI 进程，保留共享配置文件原样。

## 依赖

- Windows，已安装 Microsoft Store 的 `OpenAI.Codex` 桌面包，并已启动过桌面应用以生成配置。
- Node.js 位于 `%ProgramFiles%\nodejs\node.exe`，全局安装的 `@openai/codex` 入口位于 `%APPDATA%\npm\node_modules\@openai\codex\bin\codex.js`。自定义 npm 前缀或 Node 版本管理器可能使用不同路径。
- 编译需要 Go 1.23 或更高版本。运行已编译的启动器无需 Go 环境或源码目录。

## 构建和安装

在本目录打开 PowerShell，依次执行以下命令，确认测试和构建成功。

```powershell
go test ./...
go vet ./...
go build -trimpath -buildvcs=false -ldflags="-s -w" -o .\codex.exe .
.\codex.exe --version
(.\codex.exe mcp get node_repl --json | ConvertFrom-Json).transport.command
```

确认输出中的 `command` 指向用户目录中的 `node_repl.exe`。选择用户 `PATH` 中排在 npm 目录之前的目录安装启动器。以下示例使用 `$HOME\.local\bin`，并保留任何已有的同名文件。

```powershell
$bin = Join-Path $HOME '.local\bin'
New-Item -ItemType Directory -Path $bin -Force | Out-Null
[IO.File]::Copy((Resolve-Path -LiteralPath '.\codex.exe').Path, (Join-Path $bin 'codex.exe'), $false)
```

如果该目录尚未排在 npm 目录之前，请在 Windows 的用户环境变量中调整 `Path`。退出并重新打开终端或 T3 Code，从其他目录运行 `Get-Command codex -All`，确认新入口排在首位。T3 Code 使用默认的 `codex` 命令即可。显式调用 npm 的 `codex.cmd` 或指定原程序绝对路径会跳过启动器。

## 限制与卸载

- 启动器会把插件定义作为进程参数传递。不要在插件清单里写入明文凭证，也不要公开未经检查的进程命令行或诊断日志。
- 如果商店目录结构或插件清单格式改变、文件无法读取，或参数过长，部分或全部覆盖可能失效。桌面更新后可用 `codex mcp get node_repl --json` 复查启动路径。
- 退出使用该入口的进程后，移除自己安装的 `codex.exe` 即可恢复原有命令解析。私有缓存按版本保留，可按需清理。请保留桌面版自己的 `%LOCALAPPDATA%\OpenAI\Codex` 目录。
