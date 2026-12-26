# Maya MCP 本地代理

可以先开 T3 Code，再开 Maya。客户端通过 stdio 启动 [proxy.mjs](./proxy.mjs)，即使 Maya 离线也能握手并列出工具。打开 Maya、确认启用 MCP 后，在原会话里调用 `get_version_information_maya` 即可验证连接。

已在 Windows、Node.js 26 和 Maya 2027.3 上验证。只用 Node.js 内置模块，无需安装 npm 依赖。代理不启动 Maya，不监听端口。

## 一次性配置

1. 在 Maya 的「窗口 → 设置/首选项 → 首选项 → MCP」勾选「Maya MCP 服务器」。要跨重启使用同一令牌，在「新令牌」选「需要」（Demand）。按工作需要选择读写或只读，保存并确认 Maya 的提示。
2. 重新打开 MCP 首选项，复制 **mcp.json 条目**。在本目录的 PowerShell 中运行 `./pair.ps1`。脚本用 Windows 当前用户的 DPAPI 加密令牌，写入 `%LOCALAPPDATA%/maya-mcp-proxy/<端口>.dpapi`，完成后清除剪贴板中的这份配置。重新生成令牌后重复这一步。
3. 在客户端将 `maya` 设为 stdio 服务，命令填 `node`，唯一参数填 `proxy.mjs` 的绝对路径。可在本目录运行下面两条命令取得路径。

   ```powershell
   (Get-Command node -CommandType Application).Source
   (Resolve-Path -LiteralPath ./proxy.mjs).Path
   ```

4. 默认连接 `http://127.0.0.1:27210/mcp`。如果 Maya 显示其他端口，给该服务设置 `MAYA_MCP_PORT`。代理只连接指定端口，多开 Maya 时先核对目标场景。也可以通过客户端的机密环境变量 `MAYA_MCP_TOKEN` 提供令牌原文，优先于本地配对文件。
5. 更换客户端配置后新建一次会话。此后 Maya 离线时工具会返回提示，恢复连接后直接重试。代理不会自动重发场景操作。请求中断后，已排队的破坏性操作会取消，请先核对场景。

## Maya 启动时请求打开 MCP

在 Maya 的 MEL 命令行运行 `internalVar -userScriptDir;` 查看用户脚本目录。把 [userSetup.mel](./userSetup.mel) 放到该目录。如果已有同名文件，先备份并合并内容，保留原有启动逻辑。

脚本在交互界面就绪后调用 Maya 自带的 MCP 开关，保留权限和令牌偏好。Maya 可能要求确认启动本地 HTTP 服务，取消后可通过状态栏的 MCP 图标手动开启。删除这一段启动脚本即可停用自动启动。参见 [Autodesk 连接说明](https://help.autodesk.com/cloudhelp/2027/ENU/Maya-MCP/files/GUID-02256A0B-00A7-4E7C-B62F-21C1FA1A4D2F.html) 和 [令牌偏好](https://help.autodesk.com/cloudhelp/2027/ENU/Maya-Customizing/files/GUID-2D8ACC66-06CD-4F7D-93BB-ECD180900277.htm)。

## 工具与验证

[catalog.json](./catalog.json) 保存 Maya 2027.3 读写模式的 `tools/list` 和 `resources/list` 结果。15 个工具中有 2 个只供脚本审批界面调用。脚本预览页面由运行中的 Maya 提供，客户端需要支持 MCP Apps。只读模式下，离线目录仍会列出完整工具，实际可用权限由 Maya 决定。升级 Maya 后应核对目录与新版本的工具定义。

在本目录运行 `node --test proxy.test.mjs`，测试使用临时本地端口和模拟服务。验证真实连接时可查询版本，并读取 `ui://maya/script-viewer`，这两项都不会修改场景。
