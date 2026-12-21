# Unreal MCP 本地代理

即使 Unreal Editor 还没启动，T3 Code 等 MCP 客户端也能完成初始化并列出工具。打开工程后，在原会话中调用 `list_toolsets` 即可连接编辑器。

客户端通过标准输入输出（stdio）启动[代理](./proxy.mjs)。代理只访问本机的 Unreal MCP，默认地址为 `http://127.0.0.1:8059/mcp`。它不监听端口，不启动编辑器，也不需要常驻服务。

## 快速配置

已在 Node.js 26 和 Unreal Engine 5.9 上验证，无需安装 npm 依赖。

1. 在 Unreal Editor 的插件管理器中启用 **Unreal MCP**。在编辑器偏好设置的 **Model Context Protocol** 中开启 **Auto Start Server** 和 **Enable Tool Search**，确认服务路径为 `/mcp`，记下端口号。
2. 在客户端添加或编辑名为 `unreal-mcp` 的服务，选择 **stdio**。将命令设为 `node`，唯一参数为 `proxy.mjs` 的绝对路径。若客户端找不到 `node`，请使用可执行文件的绝对路径。
3. 如果编辑器端口不是 `8059`，在该服务的环境变量中将 `UNREAL_MCP_PORT` 设为实际端口。代理只连接指定端口。
4. 保存配置并新建一次会话。关闭 UE 时应能列出四个工具。打开目标工程后，调用 `list_toolsets` 确认能读到工具集。多个工程共用一个端口时，写入前先核对当前工程路径。

在本目录打开 PowerShell，依次运行以下命令可得到上述命令和参数的绝对路径。

```powershell
(Get-Command node -CommandType Application).Source
(Resolve-Path -LiteralPath ./proxy.mjs).Path
```

## 离线和重连行为

- `initialize`、`ping` 和 `tools/list` 在本地完成。工具调用和资源请求才会连接 UE。离线时资源列表为空，工具调用返回提示。
- [工具定义](./tools.json) 对应 UE 5.9 的四个工具入口，即 `list_toolsets`、`describe_toolsets`、`describe_tools` 和 `call_tool`。具体工具集和参数由当前工程实时提供。升级 UE 后若入口发生变化，应重新核对这份文件。
- 每个代理进程依次向 UE 提交请求。过期会话返回空 HTTP 404 时，只读查询会重新连接并重试一次。`call_tool` 可能修改场景，代理不会自动重发。换会话时，旧队列里的 `call_tool` 也会被拦截。若执行中断，先检查工程实际状态。

如需恢复直连，将客户端中的同名服务切回 HTTP，填入编辑器实际监听的 MCP 地址并新建会话。

## 回归测试

在本目录运行 `node --test proxy.test.mjs`。测试使用临时本地端口和模拟编辑器，覆盖离线启动、恢复连接、进度事件、会话切换和写入后断线，不会访问实际工程。
