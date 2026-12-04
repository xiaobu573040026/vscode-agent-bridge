# VSCode Agent Bridge — 架构设计与上游研究

> 版本：0.1 设计稿（2026-12-05）
> 一句话：把 VS Code 变成 AI 智能体的**语义后端**，而不是又一个聊天窗口。

## 0. 目标与非目标

**目标**
1. 智能体（DSH / Claude Code / Cursor / 任何 MCP 客户端 / 任何能开子进程的 CLI）能用一行命令或一条 MCP 调用，拿到 VS Code 里**已经算好的**语义信息：诊断、定义、引用、类型、签名、大纲。
2. 智能体的修改能**落进编辑器**（WorkspaceEdit），并获得人在环的 diff 确认。
3. 三种接入形态统一：本机 CLI（命名管道）、MCP stdio、MCP streamable HTTP。
4. 所有能力可在 UI 面板里**逐项开关**，并且有审计记录与调用统计。

**非目标**
- 不做对话式 IDE（那是 Cline / Continue 的战场）。
- 不内嵌模型，不代理 API key。
- 不重复智能体已有的 read/write/grep/bash；只在"VS Code 独有的语义与协同能力"上做增量。

## 1. 上游全景矩阵

| 项目 | 传输 | 工具面 | 协同/UI | 许可 | 可借鉴 | 不可借鉴 |
|---|---|---|---|---|---|---|
| tjx666/vscode-mcp | 命名管道 + stdio + CLI | 诊断、符号、引用、rename、打开文件 | 仅状态栏 | ISC（仓库另有 Anti-996 文本，存疑） | 包分层（ipc/core/server/cli/bridge）、schema 驱动的 CLI flag 生成、按 workspace 派生管道名 | 代码本身（许可存疑） |
| juehang/vscode-mcp-server | streamable HTTP | 文件/编辑/终端/诊断/符号五组可裁剪 | 仅状态栏 | MIT | 工具分组开关、Express + StreamableHTTPServerTransport 的接法、WorkspaceEdit 用法 | 单 workspace 限制、无认证 |
| acomagu/vscode-as-mcp-server | stdio（npx 桥）+ relay | 终端、调试、text_editor、preview、VSCode 命令 | diff 审阅、状态栏 | 待核 | DiffViewProvider、confirmation_ui、TerminalManager/Process、debug_tools | 工具面偏窄、无统计 |
| bestK/vscode-internal-command-mcp-server | HTTP+SSE | 执行 VSCode 内部命令 | 白名单 | 待核 | 命令白名单思路 | 需源码 F5 安装，分发差 |
| block/vscode-mcp | — | — | — | — | 已归档，仅作失败案例 | 全部 |
| blackwell-systems/agent-lsp | stdio | 66 个 LSP 工具 | 无 | 待核 | "不依赖编辑器 GUI"的 LSP 直连思路 | 与编辑器状态脱节 |
| jonrad/lsp-mcp / bug-ops/mcpls | stdio | LSP 通用桥 | 无 | 待核 | 多语言 LSP 生命周期管理 | 无 VS Code 上下文（选区、打开的文件、未保存缓冲） |
| Cline / Continue / Roo / Kilo | 扩展内 agent | 全栈 | diff、checkpoint、auto-approve | Apache/MIT | 人机协同的交互范式、审批粒度 | 整个产品形态 |

**结论**：没有一个项目同时具备「三种传输 + 分组开关 + UI 控制台 + 人在环 diff + 审计统计」。这正是本项目的位置。

## 2. 借鉴清单（逐项：来源 → 我们的做法 → 为什么更好）

| # | 借鉴点 | 来源 | 我们的实现 | 增量价值 |
|---|---|---|---|---|
| 1 | 按 workspace 派生通道名，多窗口互不干扰 | tjx666 | 管道名 = `pipe:vscode-agent-bridge-<md5(小写fsPath)8位>`，**同时提供** `list_workspaces` 发现 | 修掉他们的盘符大小写坑（实测 `C:` 与 `c:` 得到不同 hash） |
| 2 | 工具定义与传输解耦（core 层只描述 schema+handler） | tjx666 | `src/core/tools/*.ts` 导出 `ToolDefinition`，三个 adapter 共用 | 一份定义，三端一致，不会出现 CLI 与 MCP 行为漂移 |
| 3 | 工具分组开关 | juehang | 四组：sense / edit / run / collaborate，UI 与配置双入口 | 按客户端能力裁剪，避免与智能体原生工具打架 |
| 4 | diff 审阅（人逐块接受/拒绝） | acomagu | `propose_edit` 工具：先写影子文档 → 打开 diff → 等人决策 → 再落盘 | 智能体无法静默改文件，"人在环"成为默认而非可选 |
| 5 | 终端输出捕获与 ANSI 清洗 | acomagu | TerminalManager + 输出环形缓冲 + `get_terminal_output` | 支持后台任务与超时，返回结构化 exitCode |
| 6 | 调试会话控制 | acomagu | `debug_start / debug_stop / debug_state`，基于 vscode.debug API | 让智能体能自己下断点验证假设 |
| 7 | 命令白名单 | bestK | `execute_vscode_command` 默认关闭 + 正则白名单 + 二次确认 | 危险面默认收口 |
| 8 | LSP 直连作为降级路径 | agent-lsp | 预留 `lsp_bridge` 适配层（v0.3） | 没有 GUI 的 CI 环境也能用 |
| 9 | 审批粒度（单次/会话/永久） | Cline | `security.approvalMode: always / destructive-only / never` | 兼顾安全与效率 |
| 10 | 客户端配置片段一键复制 | 各家的文档 | 面板里直接生成 Claude/Cursor/DSH/Continue 的 JSON | 降低接入成本到"复制粘贴" |

## 3. 架构

```
┌───────────────────────── 客户端 ─────────────────────────┐
│ MCP 客户端(stdio) │ MCP 客户端(HTTP) │ CLI / 任意 shell 智能体 │
└──────────┬───────────────┬──────────────────┬───────────┘
           │               │                  │
    [mcp-stdio]      [http server]      [named pipe client]
           └───────────────┴──────────────────┘
                           │
                    ┌──────▼──────┐
                    │  core 层     │  ToolDefinition: schema + handler
                    │  校验/过滤   │  审计、统计、脱敏
                    └──────┬──────┘
                           │ EventDispatcher（管道/进程内直调）
                    ┌──────▼──────┐
                    │ extension 层 │  VSCode API：LSP、WorkspaceEdit、
                    │  服务 handlers│  Terminal、Debug、Webview
                    └──────────────┘
```

**关键决策**
- **进程内直调**：扩展自己就是 MCP 服务器宿主，HTTP/stdio 服务器跑在扩展进程内（Node 侧），不额外拉起子进程。好处：零 IPC 延迟、无版本错配；代价：扩展崩溃即服务中断（可接受，因为能力本就依赖编辑器）。
- **管道保留**：给"只能开子进程"的智能体（如某些 CLI）留最轻的接入方式，也用于 `list_workspaces` 发现。
- **schema 优先**：工具参数用 zod 定义，MCP 与 CLI 的 JSON Schema 都从同一份生成。

## 4. 工具面

### sense（感知，默认开）
| 工具 | 说明 | 关键点 |
|---|---|---|
| `get_diagnostics` | 取 LSP 诊断 | 支持"仅 git 改动文件"，秒级替代 tsc/eslint |
| `get_symbol_info` | 定义/类型/实现/hover/签名 一次拿全 | 省 context，避免整文件读入 |
| `get_references` | 引用 + 上下文代码 | 可选 includeDeclaration |
| `workspace_outline` | 文件/工作区大纲 | 替代整文件读取 |
| `list_workspaces` | 发现可连接窗口 | 全局工具，不需要 workspace |

### edit（编辑，默认开，带确认）
| 工具 | 说明 |
|---|---|
| `propose_edit` | 生成 diff 让人确认后落盘（人在环） |
| `apply_edit` | 直接 WorkspaceEdit（受 approvalMode 约束） |
| `rename_symbol` | 跨文件重命名，import 自动更新 |
| `open_files` | 在编辑器打开（可后台） |
| `format_document` | 格式化当前文档 |

### run（运行，默认开）
| 工具 | 说明 |
|---|---|
| `execute_command` | 集成终端执行，带超时与 exitCode |
| `get_terminal_output` | 取指定/最近终端输出（清 ANSI） |
| `run_task` | 执行 tasks.json 里的任务并等结果 |

### collaborate（协同，默认关，按需开）
| 工具 | 说明 |
|---|---|
| `debug_start` / `debug_stop` / `debug_state` | 调试会话 |
| `preview_url` | 内置浏览器预览（前端调试） |
| `focus_editor` | 把光标移到指定位置给人看 |
| `execute_vscode_command` | 执行 VSCode 命令（白名单 + 二次确认） |

## 5. 安全模型

1. **默认只绑 127.0.0.1**，HTTP 端口随机高位（默认 3921），可选 Bearer token。
2. **路径白名单**：所有文件参数必须是工作区内路径；越界直接拒绝并审计。
3. **危险工具三重门**：分组关闭 → 未在白名单 → 未通过二次确认，任一门不过即拒绝。
4. **审计日志**：时间、客户端、工具、参数摘要（脱敏）、耗时、结果状态，环形缓冲 + 可导出。
5. **不落凭据**：token 存在 SecretStorage，不进日志。

## 6. UI 面板（Webview）

单页仪表盘，四个区块：
1. **状态**：运行中/停止、传输方式（pipe/stdio/http）、地址、客户端连接数、版本。
2. **工具**：四组折叠列表，每项一个开关 + 最近 24h 调用次数/成功率/P95 耗时。
3. **安全**：approvalMode、workspaceOnly、token、白名单编辑。
4. **接入**：一键复制各客户端配置片段（Claude Desktop / Cursor / DSH / Continue / 通用 mcpServers）。
底部：审计日志滚动（可暂停/导出）。

状态栏：图标 + 悬停显示连接数与今日调用数，点击打开面板。

## 7. 迭代与维护

- **语义化版本**：0.x 阶段 minor 变更可破坏；1.0 起严格 semver。
- **CI**：lint（eslint）+ 单测（vitest）+ 打包（vsce package）+ 产物校验（vsix 体积/文件清单）。
- **发布**：GitHub Release 附 vsix；Marketplace 可选。
- **回流验证**：每个工具必须有"在真实仓库里的验收脚本"（`scripts/verify-*.mjs`），CI 跑无 GUI 的单测，发布前人工跑一次真机验收。
- **issue 模板**：bug / feature / tool-request，强制附 `vsab doctor` 输出。

## 8. 风险与未决

| 风险 | 影响 | 缓解 |
|---|---|---|
| 扩展进程内跑 HTTP 服务被安全软件拦截 | 连接失败 | 端口可改；提供 pipe 降级；doctor 命令自检 |
| 多窗口同名工作区 | 管道 hash 冲突 | hash 输入含小写 fsPath，同名不同路径不冲突；同路径多窗口则后启动者接管并告警 |
| 大仓库 diagnostics 慢 | 超时 | 默认只查 git 改动；支持 filePaths 精确指定；超时可配 |
| 与智能体原生工具重复 | 工具选择混乱 | 分组默认值：sense 开、edit 开、run 开、collaborate 关 |
| 上游许可差异 | 法律风险 | 只借鉴架构思想，代码全部自写；不复制任何源文件 |
