# Changelog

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
