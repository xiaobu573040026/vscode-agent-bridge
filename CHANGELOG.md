# Changelog

## 0.1.5

### 修复

- **stdio 帧格式**：CLI 此前按 LSP 习惯输出 `Content-Length: n\r\n\r\n{json}`，而 MCP 的 stdio 传输规定一行一个 JSON。标准客户端（含 DSH 的 `@deepseek-ai/dsh-mcp-client`）按行解析，读到的第一行不是 JSON，`initialize` 响应因此被丢弃 —— 子进程一直活着等 stdin，但工具永远不注册，外部表现是「进程在、工具不在」。现改为 NDJSON 输出；输入方向仍同时接受 NDJSON 与 Content-Length 帧（向后兼容）。
- CLI 测试的帧读取改为 NDJSON 优先、Content-Length 兜底，两种输入都有覆盖。

## 0.1.4

### 新增

- `config` 子命令：直接打印本机可用的客户端配置，自动填好扩展路径、node 路径与工作区。默认输出 DSH 的 bridge row（yaml），`--format json` 输出通用 `mcpServers`；`--server-name` 控制工具前缀。
- CLI 测试覆盖 `config` 的两种格式与 `--server-name`。

## 0.1.3

### 修复

- 版本号单源：`serverInfo.version`、`--version`、客户端 `clientInfo.version` 全部改为读取 `package.json`，不再有硬编码副本。此前 0.1.1 / 0.1.2 的扩展在 `doctor` 里仍自报 0.1.0。
- 冒烟测试新增断言：`initialize` 返回的 `serverInfo.version` 必须等于清单版本，防止再次漂移。

## 0.1.2

### 新增

- 多根工作区：一个窗口里有多个 workspace folder 时，每个根各开一条命名管道，客户端按根连接。工具上下文绑定到请求到达的那条管道所属的根，因此路径边界、相对路径解析、诊断范围都跟随该根，而不是永远取第一个根。
- 某个根启动失败只记日志，不影响其它根继续提供服务。

### 修复

- `list_workspaces` 报的通道与实际监听的通道保持一致（此前多根时只有一个根真的在监听）。

## 0.1.1

真机验收后修的三处真实缺陷，全部有复现路径。

### 修复

- `execute_command` 在终端没有 shell integration 时只发不取，输出与退出码全丢。现改为回退到扩展宿主子进程执行，返回真实 `output` / `exitCode`，并用 `executedIn` 标明执行位置。
- `apply_edit` 用 `workspace.saveAll()` 判断保存结果，而它对只存在于内存文档集的文件会返回成功却不写盘。现改为逐文件 `doc.save()`，失败则回退 `workspace.fs.writeFile`，返回 `savedFiles` / `saveErrors`，以磁盘为准。
- `workspace_outline` 用 `instanceof vscode.DocumentSymbol` 判别返回类型，跨扩展宿主边界不可靠，且未打开的文档拿不到符号。现改为按字段形状判别，并在为空时先聚焦文档重试，返回 `note` 说明原因。

### 新增

- `dist/cli.js`：`mcp` / `call` / `list` / `doctor` 四个子命令，把任意 stdio MCP 客户端桥到命名管道，并可脱离编辑器直接调工具。
- 离线验收：`test/vscode-mock.ts` + `test/smoke.ts`（18 项）+ `test/cli-test.mjs`（4 项）。

## 0.1.0

首个可安装版本。

### 新增

- 四组工具：sense（6）/ edit（6）/ run（3）/ collaborate（9）
- 双传输：Windows 命名管道（NDJSON）+ streamable HTTP（POST /mcp）
- 自写 MCP JSON-RPC 协议层（initialize / tools.list / tools.call / ping），零运行时依赖
- Webview 控制面板：状态、传输开关、安全设置、逐工具开关、实时统计、审计流水
- 安全模型：工作区边界校验、审批模式、命令白名单、审计环形缓冲
- `propose_edit` 走 VS Code diff 预览并等待人工确认
- `execute_command` 走集成终端 + shell integration 捕获输出与退出码

### 修复

- 通道名对工作区路径大小写敏感导致 `connect ENOENT`（路径先规范化再取哈希）
