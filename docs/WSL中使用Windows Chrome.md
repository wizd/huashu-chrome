# 在 WSL 中使用 Windows Chrome

本文说明如何让运行在 WSL shell 中的 agent，通过 Windows 的 `npx.cmd vcorp-chrome mcp` 使用 Windows Chrome。

适用场景如下。

- agent、Claude Code、Codex CLI 或其他 MCP 客户端运行在 WSL。
- Chrome 和 vcorp-chrome 扩展运行在 Windows。
- Chrome 中已经存在需要复用的登录态、标签页和浏览器配置。

本文采用的连接方式是让 WSL 直接启动 Windows Node.js 进程。

```text
WSL 中的 agent
    │ stdio
    ▼
Windows npx.cmd vcorp-chrome mcp
    │ ws://127.0.0.1:8899
    ▼
Windows vcorp-chrome bridge
    │ WebSocket
    ▼
Windows Chrome 扩展
    │
    ▼
Windows Chrome
```

MCP server、bridge 和 Chrome 扩展都留在 Windows 侧。WSL 只负责运行 agent，并通过 stdio 启动 Windows MCP server。

## 为什么采用这个方案

vcorp-chrome 的 Windows bridge 默认监听 Windows 的 `127.0.0.1:8899`。Windows MCP server 会读取同一台 Windows 用户目录下的 bridge token，并负责在 bridge 不存在时启动它。

如果直接在 WSL 中运行 Linux 版 `node` 或 Linux 版 `npx`，会遇到两个问题。

- Linux 进程默认读取 WSL 用户目录下的 `~/.vcorp-chrome`，读不到 Windows bridge 的 `bridge.json`。
- Linux 进程可能把 Windows bridge 误判为不存在，尝试在 WSL 内再启动一个 bridge。

让 WSL agent 启动 Windows `npx.cmd` 可以避开这两个问题。MCP server 使用 Windows 的用户目录、进程环境和 bridge，Chrome 扩展也不需要重新安装。

## 前置条件

### Windows 侧

在 Windows PowerShell 中确认 Node.js、npm 和 vcorp-chrome 可用。

```powershell
node --version
npm --version
npx.cmd --version
npx.cmd vcorp-chrome doctor
```

`doctor` 应该能看到类似结果。

```text
握手正常 · Chrome 扩展在线
```

如果扩展没有安装，先在 Windows PowerShell 中执行安装流程。

```powershell
npx.cmd vcorp-chrome install
```

然后在 Windows Chrome 中完成扩展安装和授权。扩展安装完成后，再执行：

```powershell
npx.cmd vcorp-chrome doctor
```

### WSL 侧

WSL 需要能够启动 Windows 程序。可以用下面的命令确认 Windows 命令互操作功能正常。

```bash
cmd.exe /c ver
cmd.exe /c npx.cmd --version
```

如果 `npx.cmd` 不在 WSL 的 PATH 中，先找到 Windows Node.js 的实际路径。

```bash
where.exe npx
```

常见结果如下。

```text
C:\Program Files\nodejs\npx
C:\Program Files\nodejs\npx.cmd
```

对应的 WSL 路径通常是：

```text
/mnt/c/Program Files/nodejs/npx.cmd
```

也可以在 WSL 中转换 Windows 路径。

```bash
wslpath 'C:\Program Files\nodejs\npx.cmd'
```

## 配置 MCP 客户端

配置原则是让 MCP 客户端的 `command` 指向 Windows 的 `npx.cmd`。

### 直接使用 `npx.cmd`

如果 WSL 能直接找到 `npx.cmd`，优先使用这种配置。

```json
{
  "mcpServers": {
    "vcorp-chrome": {
      "command": "cmd.exe",
      "args": [
        "/d",
        "/s",
        "/c",
        "npx.cmd",
        "-y",
        "vcorp-chrome",
        "mcp",
        "--client",
        "wsl-agent"
      ]
    }
  }
}
```

### 使用绝对路径

如果 MCP 客户端找不到 `npx.cmd`，使用 Windows Node.js 的绝对路径。JSON 中的路径可以使用 WSL 风格的 `/mnt/c` 路径。

```json
{
  "mcpServers": {
    "vcorp-chrome": {
      "command": "cmd.exe",
      "args": [
        "/d",
        "/s",
        "/c",
        "\"C:\\Program Files\\nodejs\\npx.cmd\"",
        "-y",
        "vcorp-chrome",
        "mcp",
        "--client",
        "wsl-agent"
      ]
    }
  }
}
```

部分 MCP 客户端不接受带空格的绝对路径。此时可以把 Node.js 安装目录复制到不带空格的路径，或者使用 Windows 8.3 短路径。先在 Windows PowerShell 中查询：

```powershell
cmd.exe /c for %A in ("C:\Program Files\nodejs\npx.cmd") do @echo %~sA
```

然后把返回的 Windows 短路径转换成 WSL 路径。

### Codex CLI

在 WSL 中编辑 `~/.codex/config.toml`，加入：

```toml
[mcp_servers.vcorp-chrome]
command = "cmd.exe"
args = ["/d", "/s", "/c", "npx.cmd", "-y", "vcorp-chrome", "mcp", "--client", "wsl-agent"]
```

如果 `npx.cmd` 不在 PATH 中，使用绝对路径：

```toml
[mcp_servers.vcorp-chrome]
command = "cmd.exe"
args = ["/d", "/s", "/c", "\"C:\\Program Files\\nodejs\\npx.cmd\"", "-y", "vcorp-chrome", "mcp", "--client", "wsl-agent"]
```

### Claude Code

在 WSL 中执行：

```bash
claude mcp add vcorp-chrome -- cmd.exe /d /s /c npx.cmd -y vcorp-chrome mcp --client wsl-agent
```

如果需要绝对路径：

```bash
claude mcp add vcorp-chrome -- \
  cmd.exe /d /s /c '"C:\Program Files\nodejs\npx.cmd"' \
  -y vcorp-chrome mcp --client wsl-agent
```

### JSON 配置类客户端

Cursor、Gemini CLI、Windsurf、Claude Desktop 和其他使用 `mcpServers` 的客户端，可以使用：

```json
{
  "mcpServers": {
    "vcorp-chrome": {
      "command": "cmd.exe",
      "args": [
        "/d",
        "/s",
        "/c",
        "npx.cmd",
        "-y",
        "vcorp-chrome",
        "mcp",
        "--client",
        "wsl-agent"
      ]
    }
  }
}
```

配置文件必须位于 WSL 中该客户端实际读取的位置。客户端如果运行在 WSL，就配置 WSL 用户目录下的文件。客户端如果运行在 Windows，就配置 Windows 用户目录下的文件。

## 验证连接

### 第一步，确认 Windows 侧 bridge 正常

在 Windows PowerShell 中执行：

```powershell
npx.cmd vcorp-chrome doctor
```

检查以下两项。

- bridge 端口存在，通常是 `8899`
- Chrome 扩展在线

### 第二步，从 WSL 直接运行 Windows CLI

在 WSL shell 中执行：

```bash
cmd.exe /c npx.cmd vcorp-chrome doctor
```

此命令虽然由 WSL 启动，但实际执行的是 Windows Node.js 和 Windows vcorp-chrome。输出应当与 Windows PowerShell 中的检查结果一致。

如果使用绝对路径：

```bash
cmd.exe /c '"C:\Program Files\nodejs\npx.cmd"' vcorp-chrome doctor
```

### 第三步，列出 Windows Chrome 标签页

在 WSL 中执行：

```bash
cmd.exe /c npx.cmd vcorp-chrome call tabs '{"action":"list"}'
```

如果连接成功，返回结果会包含 Windows Chrome 当前可用的标签页。

也可以打开一个后台标签页进行验证：

```bash
cmd.exe /c npx.cmd vcorp-chrome call tabs '{
  "action": "new",
  "url": "https://example.com/",
  "label": "WSL connection test"
}'
```

### 第四步，重启 agent 会话

MCP 配置通常只在客户端启动时读取。修改配置后，需要完全退出并重新启动 WSL 中的 agent。

重启后，让 agent 执行一个只读任务，例如：

```text
列出当前 Chrome 标签页，并读取其中一个普通网页的标题。
```

确认 agent 返回的是 Windows Chrome 中的页面，而不是 WSL 内新启动的浏览器。

## 使用时的边界

### 不要在 WSL 中重新执行安装流程

不要把下面的命令作为 WSL 配置步骤：

```bash
npx vcorp-chrome install
```

这个命令会按当前运行环境寻找 agent 配置、用户目录和 Node.js。直接在 WSL 中运行可能会创建 Linux 侧配置，并让 WSL 误启动 Linux bridge。

安装和扩展加载应在 Windows PowerShell 中完成：

```powershell
npx.cmd vcorp-chrome install
```

WSL 侧只配置 MCP 客户端，让它通过 `cmd.exe /c` 启动 Windows `npx.cmd`。

### 不需要设置 WSL mirrored networking

本方案没有要求 WSL 直接连接 Windows 的 `127.0.0.1:8899`。WSL 启动的是 Windows MCP server，Windows MCP server 再连接 Windows bridge。

因此不需要修改：

```text
C:\Users\<Windows用户名>\.wslconfig
```

也不需要把 bridge 改为监听 `0.0.0.0`。

### 不要复制 bridge token

bridge token 会写入 Windows 用户目录，并可能在 bridge 重启时轮换。WSL agent 使用 Windows `npx.cmd` 后，会由 Windows MCP server 自动读取正确的 token。

不要把下面的文件复制到 WSL 用户目录：

```text
C:\Users\<Windows用户名>\.vcorp-chrome\bridge.json
```

### 文件路径属于 Windows 进程

MCP server 由 Windows Node.js 运行。对于 `savePath`、下载和上传相关功能，优先使用 Windows 进程能够识别的路径。

例如 Windows 路径：

```text
C:\Users\wizard\Downloads\result.mp4
```

如果 agent 在 WSL 中生成了 Linux 风格路径，例如：

```text
/home/wizard/project/input.csv
```

Windows Node.js 不一定能直接按这个路径访问。需要先转换成 Windows 路径：

```bash
wslpath -w /home/wizard/project/input.csv
```

返回的路径可以作为 Windows 侧工具参数使用：

```text
\\wsl.localhost\Ubuntu\home\wizard\project\input.csv
```

上传和下载任务中，优先使用双方都能稳定访问的 Windows 目录，例如：

```text
/mnt/c/Users/wizard/vcorp-files
```

对应 Windows 路径：

```text
C:\Users\wizard\vcorp-files
```

## 常见问题

### `npx.cmd: command not found`

先确认 WSL 是否启用了 Windows 命令互操作：

```bash
cmd.exe /c ver
```

然后查找 Windows Node.js：

```bash
where.exe npx
```

把 MCP 配置中的 `command` 改成绝对路径：

```json
{
  "command": "cmd.exe",
  "args": [
    "/d",
    "/s",
    "/c",
    "\"C:\\Program Files\\nodejs\\npx.cmd\"",
    "-y",
    "vcorp-chrome",
    "mcp",
    "--client",
    "wsl-agent"
  ]
}
```

### `doctor` 启动了错误的 bridge

如果 WSL 中执行的是：

```bash
cmd.exe /c npx.cmd vcorp-chrome doctor
```

这通常表示运行的是 Linux `npx`，而不是 Windows `npx.cmd`。

改用：

```bash
cmd.exe /c npx.cmd vcorp-chrome doctor
```

或者：

```bash
cmd.exe /c '"C:\Program Files\nodejs\npx.cmd"' vcorp-chrome doctor
```

### 本地端版本低于 Chrome 扩展版本

如果 `doctor` 报告本地端版本低于扩展版本，说明 `npx` 解析到了当前工作目录或某个本地缓存中的旧版本。使用明确的版本标签：

```bash
cmd.exe /c npx.cmd -y vcorp-chrome@latest doctor
```

MCP 配置也可以把 `vcorp-chrome` 改成 `vcorp-chrome@latest`：

```toml
[mcp_servers.vcorp-chrome]
command = "cmd.exe"
args = ["/d", "/s", "/c", "npx.cmd", "-y", "vcorp-chrome@latest", "mcp", "--client", "wsl-agent"]
```

### Windows 侧显示扩展在线，但 WSL agent 连接失败

按下面顺序检查：

```powershell
npx.cmd vcorp-chrome doctor
```

```bash
cmd.exe /c ver
cmd.exe /c npx.cmd --version
cmd.exe /c npx.cmd vcorp-chrome doctor
```

然后确认 MCP 配置中的 command 是 `npx.cmd` 或 Windows Node.js 的绝对路径。修改配置后，完全重启 agent。

### `NO_EXTENSION`

这表示 Windows MCP server 已经连接到 bridge，但 bridge 没有连接到 Chrome 扩展。回到 Windows Chrome 中点击 vcorp-chrome 扩展的重连操作，然后在 Windows PowerShell 中再次检查：

```powershell
npx.cmd vcorp-chrome doctor
```

### 标签页能列出，但文件上传或下载失败

这通常是路径格式问题。浏览器和 bridge 在 Windows 侧运行，上传文件时使用 Windows 可访问的路径。

```bash
wslpath -w /home/wizard/project/input.csv
```

或者把文件放在 Windows 目录下，再把对应的 `/mnt/c/...` 路径传给 agent。

## 排错日志

Windows 侧的 vcorp-chrome 状态和日志位于：

```text
C:\Users\<Windows用户名>\.vcorp-chrome\
```

主要文件如下。

```text
bridge.json     bridge 端口、进程和临时 token
bridge.log      bridge 运行日志
audit.jsonl     浏览器操作审计日志
```

在 Windows PowerShell 中查看最近的操作：

```powershell
npx.cmd vcorp-chrome audit -n 50
```

查看 bridge 日志：

```powershell
Get-Content "$env:USERPROFILE\.vcorp-chrome\bridge.log" -Tail 100
```

WSL 中的 agent 日志只反映 MCP 客户端和 Windows MCP server 的 stdio 状态。Chrome 页面操作的最终证据应以 Windows 侧 vcorp-chrome 回执和 `audit.jsonl` 为准。

## 安全边界

本方案让 WSL 中的 agent 获得 Windows Chrome 的操作能力。浏览器控制仍然受 vcorp-chrome bridge、Chrome 扩展和 MCP 工具策略约束。

- WSL agent 不需要读取 Chrome profile、Cookie 数据库或密码库。
- WSL agent 不需要知道 bridge token。
- Chrome cookie 和登录态继续留在 Windows Chrome 中。
- Windows bridge 仍然只监听 Windows 本机的 `127.0.0.1`。
- MCP server 与 bridge 之间继续使用 bridge token。
- 浏览器操作仍然写入 Windows 侧的审计日志。

不要把 Windows `npx.cmd` 替换成一个在 WSL 中运行的 Linux `npx`，除非你已经为 Linux MCP server 单独设计了 bridge 配置、token 同步和进程启动策略。

## 最小配置清单

Windows PowerShell：

```powershell
npx.cmd vcorp-chrome doctor
```

WSL shell：

```bash
cmd.exe /c npx.cmd --version
cmd.exe /c npx vcorp-chrome doctor
cmd.exe /c npx vcorp-chrome call tabs '{"action":"list"}'
```

Codex CLI：

```toml
[mcp_servers.vcorp-chrome]
command = "cmd.exe"
args = ["/d", "/s", "/c", "npx.cmd", "-y", "vcorp-chrome", "mcp", "--client", "wsl-agent"]
```

完成配置后，重启 WSL 中的 agent。只要 `doctor` 能看到 Windows Chrome 扩展在线，MCP 客户端就可以通过 Windows Chrome 的真实登录态读取页面和执行浏览器操作。

