# 本地 MCP 网关

此扩展分支提供配对云端访问标准 Streamable HTTP MCP 的本机连接器。配置入口在侧栏的「本地 MCP 连接」。填写服务 ID、MCP URL、API Key 和允许调用的精确工具名，即可让配套 Maker 的 Agent Manager 任务发现 `local-<service>` 工具。

配置按配对服务器与设备隔离，保存在 `chrome.storage.session`。API Key 只由扩展加入目标 MCP 的 `Authorization: Bearer` 或 `X-API-Key` 请求头。连接配置、上游 Session ID 和 API Key 不经云端通道上报。浏览器重启、扩展更新或重载后需重新登记。

每次工具调用都展示任务、工具和完整参数，由用户允许当前调用。确认等待上限 60 秒，其他浏览器自动批准开关不会覆盖此授权。修改或撤销服务、暂停控制、解除配对和断线都会终止正在等待的请求。已发给服务的操作可能已生效，需要核实其实际结果。

目标 URL 使用可信 HTTPS，HTTP 仅接受字面量回环地址 `127.0.0.1` 或 `[::1]`。连接器拒绝 URL 凭据、查询参数和重定向，使用 `credentials: omit` 避免携带浏览器 Cookie。云端只能提供服务 ID 和工具参数，本机按已登记的端点与工具白名单执行。

支持协议版本 `2025-11-25`、`2025-06-18`、`2025-03-26`，JSON 与 POST SSE 响应、工具发现分页、状态型上游会话及会话关闭。此版只提供工具能力。资源、提示词、OAuth、stdio、后台订阅与 SSE 断线续传尚未实现。

配套 Maker 需开启 `OVM_PUBLISH=1` 和 `OVM_LOCAL_MCP_GATEWAY=1`，使用可信 HTTPS 公共入口。手动 Agent Manager 任务必须显式锁定这台本人浏览器。每次调用会在扩展侧栏等待本机确认。工具结果会进入云端和模型，应只登记任务所需的工具。

运行 `npm run test:local-mcp` 验证本机客户端。测试覆盖密钥隔离、白名单、本机确认、撤销与关闭后的请求、JSON/SSE 和标准 MCP SDK 状态型服务端互通。
