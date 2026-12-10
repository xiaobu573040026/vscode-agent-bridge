# VSCode 智能体桥（VSCode Agent Bridge）

> 把 VS Code 的语言服务、诊断、diff 审阅和调试器，接到任意支持 MCP 的编码智能体上。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.90.0-007ACC.svg)](https://code.visualstudio.com/)
[![MCP](https://img.shields.io/badge/MCP-2025--06--18-6f42c1.svg)](https://modelcontextprotocol.io)

---

## 这是什么

VSCode 智能体桥是一个 VS Code 扩展。它把编辑器内部那些**智能体拿不到、却又最值钱的能力**暴露成一套 [Model Context Protocol](https://modelcontextprotocol.io) 工具：

- 语言服务器已经算好的**诊断**（不用再跑一遍 tsc / eslint）
- **符号解析**：定义、类型定义、实现、引用、悬停文档、签名
- 带 **diff 预览 + 人工确认**的编辑
- 编辑器里**可见**的集成终端执行，并回传输出与退出码
- **调试器**控制：启动会话、下断点、停止

智能体自己通常已经有读写文件和跑 shell 的能力。它缺的是**语义**和**人的视线**。这个扩展补的就是这两块。

## 为什么不是又一个 MCP 包装器

同类项目各有取舍，我们把它们的长处合并，并补上它们都缺的那一层：

| 能力 | 本项目 | 常见同类实现 |
| --- | --- | --- |
| 传输 | 命名管道 **+** streamable HTTP 双通道 | 多数只有其中一种 |
| 分组开关 | 组级 + **单工具级**双层开关 | 只有全局或环境变量 |
| 控制界面 | 内置 Webview 控制台（状态/工具/安全/审计） | 通常只能改 settings.json |
| 编辑审阅 | 打开真实 diff 并等待人点确认 | 直接落盘 |
| 读取形状 | 目录/glob/文本搜索/文件信息/多文件片段**五件套**，默认跳过重目录 | 常只有单文件读 |
| 结果预算 | 40000 字符硬预算，文本头 60%+尾 40%，JSON 变成合法截断对象 | 无，或直接截断成坏 JSON |
| 危险命令 | `rm`/`dd` 按参数解析判定，命中即强制人工确认（`approvalMode: never` 也绕不过） | 无 |
| 审计与统计 | 环形审计日志 + 每工具 p95 延迟 | 无 |
| 路径安全 | 工作区边界校验，越界报错 | 常常不校验 |
| 依赖 | **零运行时依赖** | 普遍依赖 MCP SDK |

最后一行的意义：协议层是自写的 400 行 JSON-RPC 实现，不随第三方 SDK 的大版本漂移而失效。这是长期维护的代价与红利。

## 快速开始

### 1. 安装

```bash
code --install-extension vscode-agent-bridge-0.1.9.vsix --force
```

扩展在 VS Code 启动后自动激活（`onStartupFinished`），并按当前工作区创建一个命名管道通道。

### 2. 打开控制台

命令面板（`Ctrl+Shift+P`）执行 **`智能体桥: 打开控制面板`**。面板里有四块：状态、传输、安全、工具。

### 3. 接到你的智能体

先让 CLI 把配置打出来——它会自动填好本机扩展路径、node 路径和工作区，不需要手抄：

```bash
node "<扩展目录>/dist/cli.js" config --workspace "<VS Code 里打开的文件夹>"     # DSH bridge row（yaml）
node "<扩展目录>/dist/cli.js" config --format json --workspace .               # mcpServers（通用客户端）
```

`--server-name`（默认 `vscode`）决定工具前缀，挂上后是 `mcp__vscode__get_diagnostics` 这一组。

**stdio（最常见）**——扩展内的 CLI 把命名管道桥成 stdio，任何 MCP 客户端都能接。帧格式是 **NDJSON**（一行一个 JSON），不是 LSP 的 `Content-Length` 头：后者会让按行解析的标准 MCP 客户端读不到握手响应，表现为「进程活着、工具却从不出现」。

```json
{
  "mcpServers": {
    "vsab": {
      "command": "node",
      "args": [
        "C:/Users/you/.vscode/extensions/vsab.vscode-agent-bridge-0.1.9/dist/cli.js",
        "mcp",
        "--workspace",
        "C:/absolute/path/to/workspace"
      ]
    }
  }
}
```

发布到 npm 后也可以用 `npx -y vscode-agent-bridge mcp --workspace <dir>`。

无人值守的客户端（批处理、CI、后台 agent）如果在无窗口环境里调危险工具，
加 `--approval-mode never` 让它别卡在编辑器的审批提示上（编辑器仍然守 `workspaceOnly`）：

```bash
node dist/cli.js mcp --workspace <dir> --approval-mode never
```

不接客户端也能直接调，用于排障和脚本：

```bash
node dist/cli.js doctor --workspace .                       # 通道、握手、工具数量
node dist/cli.js list   --workspace .                       # 工具清单
node dist/cli.js call get_diagnostics --json '{}' --workspace .
node dist/cli.js call read_file_range --json '{"file":"src/index.ts","startLine":1,"endLine":20}' --workspace .
```

**streamable HTTP**——先在面板里打开 HTTP 传输，然后把 URL 填给客户端：

```json
{
  "mcpServers": {
    "vsab": { "type": "http", "url": "http://127.0.0.1:3921/mcp" }
  }
}
```

多根工作区（一个窗口里加了多个文件夹）时，每个根各有一条管道，客户端用 `--workspace` 指向哪个根就连哪条；`list_workspaces` 会列出每个根各自的通道。

> 管道名由工作区路径决定：`\\.\pipe\vscode-agent-bridge-<md5(规范化路径) 前 8 位>`。
> 路径先统一成小写正斜杠再取哈希，因此 `C:\Repo` 与 `c:/repo` 指向同一个通道——这是上游工具踩过的坑，我们在协议层就消掉了。

**DSH（DeepSeekRuntime）**——DSH 自带官方 MCP 客户端桥（`@deepseek-ai/dsh-mcp-client`），任何 stdio MCP 服务器都能挂成一条 bridge row。`config` 的默认 yaml 输出就是这段，把它贴进 `~/.dsh/profiles/<profile>/cordis.patch.yml`，与 `- id: windows-mcp-bridge` 同级：

```yaml
- id: vsab-bridge
  name: "@deepseek-ai/dsh-mcp-client"      # 缺这行 loader 不会挂载，row 被静默忽略
  disabled: false
  config:
    serverName: vscode
    transport: stdio
    command: node
    args:
      - C:/Users/you/.vscode/extensions/vsab.vscode-agent-bridge-0.1.9/dist/cli.js
      - mcp
      - --workspace
      - C:/absolute/path/to/workspace
    toolCallTimeoutMs: 120000
    failOnStartupError: false
    reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 }
```

`serverName` 就是工具前缀，挂上之后智能体看到的是 `mcp__vscode__get_diagnostics`、`mcp__vscode__apply_edit` 这一组。改完重启 DSH：bridge 在宿主启动时拉起 CLI，CLI 再去连本窗口的命名管道——**VS Code 窗口必须开着**，否则连接会 ENOENT（这也是为什么 `failOnStartupError` 建议保持 `false`：VS Code 没启动不该拖垮智能体自身）。

## 已验证（真机）

VS Code 1.149.0 / Windows 11 / Node 24，扩展装进真实编辑器后逐项调通，不是模拟：

| 场景 | 实测结果 |
|---|---|
| `doctor` | 握手成功，`serverInfo` 返回，16 个工具可用（collaborate 组默认关闭） |
| `read_file_range` | 读到真实工作区文件内容与总行数 |
| `get_diagnostics` | 对 `src/extension.ts` 返回 `No diagnostics.` |
| `get_symbol_info` | 定位到 `activate` 定义行，并追到 TypeScript 库里的类型定义 |
| `workspace_outline` | `core/registry.ts` 返回 12 个节点（类/函数/变量，带层级） |
| `search_symbols` | `ToolRegistry` → 类定义的文件:行:列 |
| `apply_edit` | 落盘后 `od -c` 核对，磁盘字节真的变了；`savedFiles` 与磁盘一致 |
| `execute_command` | 宿主回退执行，`exitCode=0`，`output="42"` |
| `list_workspaces` | 返回真实 `fsPath` 与由它派生的通道名 |

离线部分另有 45 项协议断言（`test/smoke.ts`）与 11 项 CLI 断言（`test/cli-test.mjs`），都用 `vscode` 替身跑，不依赖编辑器。

## 已知限制

- `propose_edit` 的设计就是要人点确认，自动化只覆盖了参数校验与超时分支，人在环里的那一下需要你亲手点。
- 终端没有 shell integration 时（部分 shell / 配置），`execute_command` 回退为扩展宿主子进程：有输出、有退出码，但没有终端 UI。想"看得见地执行"就把 `terminal.integrated.shellIntegration.enabled` 打开。
- Markdown 等非代码文件的 outline 依赖对应语言扩展提供 `documentSymbol`，内置 markdown 语言服务未给出符号时返回空并附 `note`。
- 刚安装或刚重载窗口后，扩展宿主冷启动约 30–60 秒通道才可连；CLI 此时报 `connect ENOENT` 并打印三条 checklist，不是装错了。

> 智能体侧的判断规则（什么时候用哪个、哪些结果可以信）见 [docs/AGENT-USAGE.md](docs/AGENT-USAGE.md)。

## 工具参考

### sense —— 语义感知（只读）

| 工具 | 说明 |
| --- | --- |
| `get_diagnostics` | 读取语言服务器已算好的诊断，可按文件/严重级/诊断码（`codes`）/消息文本（`query`）过滤，`changedOnly` 只看 git 改动 |
| `get_symbol_info` | 位置处的定义、类型定义、实现、引用、悬停文档、签名 |
| `get_references` | 全工作区引用查找 |
| `workspace_outline` | 单文件结构大纲（类比 VS Code 大纲视图） |
| `search_symbols` | 按标识符搜文件内容（文本匹配，不是符号索引；要符号索引请用 `workspace_symbols`） |
| `list_workspaces` | 列出窗口与对应的通道地址，用于确认连对了窗口 |
| `get_symbol_documentation` | 符号的 hover 文档 + 定义/类型定义位置；按符号名或行号定位 |
| `get_call_hierarchy` | 谁调用它（`incoming`）/ 它调用谁（`outgoing`），跨文件结构化 |
| `get_signature_help` | 光标处调用的参数列表与当前参数位置 |
| `get_document_links` | 文件内可跳转链接（含相对链接解析） |
| `get_usage_stats` | 本会话各 vsab 工具的调用次数（按次数降序），`reset=true` 清零；用来验证 agent 是否真的在用这些工具 |
| `get_changed_files` | 跨嵌套仓库的工作树改动清单，带 `kind` 分类、每仓库计数与当前分支 `branch` |
| `workspace_symbols` | 按名字在整工作区检索符号索引（真正的 `Ctrl+T`）；冷窗口会自动唤醒语言服务后重试 |
| `list_directory` | 列目录结构（`depth` ≤6），默认跳过 `node_modules` 等重目录，条目带 `/` 后缀表示目录 |
| `find_files` | 按 glob 找文件，尊重 `files.exclude`/`search.exclude`，比递归读目录快 |
| `search_files` | 全工作区文本/正则搜索，回 `文件:行:列` + 该行预览 |
| `get_file_info` | 路径是否存在、文件还是目录、大小、行数、语言 id、缓冲是否未保存、mtime |
| `read_files` | 一次读多个文件或片段（每项独立 `startLine`/`endLine`/`maxChars`，整次有总字符预算） |
| `get_diagnostics_for_symbol` | 按符号聚合诊断：只回落在该符号声明范围内的，滤掉整文件噪声 |
| `restart_language_server` | 重启某个语言服务（改过 tsconfig/依赖/生成类型后，比继续读旧诊断可靠） |
| `get_git_diff` | 取 diff 补丁文本（默认未暂存，`staged` 取已暂存；不给 `file` 时扫候选仓库） |
| `get_blame` | 逐行提交/作者/日期（`--line-porcelain`，与语言环境无关）；文件有未保存改动会拒绝 |
| `list_conflicts` | 列出处于合并冲突状态的文件（工作区与暂存区两处都看） |

### edit —— 编辑

| 工具 | 危险 | 说明 |
| --- | --- | --- |
| `propose_edit` | ⚠️ | 打开 diff 预览，等人点「应用修改」才落盘 |
| `apply_edit` | ⚠️ | 直接落盘，受 `approvalMode` 约束 |
| `rename_symbol` | ⚠️ | 走 LSP 重命名，跨文件改导入 |
| `open_files` | | 在编辑器里打开文件并定位 |
| `format_document` | | 用配置好的格式化器格式化 |
| `read_file_range` | | 读编辑器视角的文件内容（含未保存缓冲）；缓冲落后于磁盘时标记 `diskChanged` |
| `revert_file` | ⚠️ | 丢弃缓冲、重新读盘（外部工具改过文件后用） |
| `git_stage` | ⚠️ | 暂存 / 取消暂存路径（`unstage:true`），改索引前先经审批 |
| `create_file` | ⚠️ | 新建并写入（父目录自动创建），默认拒绝覆盖已存在文件；改已有文件请用 `apply_edit`（有 diff 审阅、可撤销） |
| `copy_file` | ⚠️ | 按字节复制文件（父目录自动创建），默认不覆盖；与 `rename_file` 不同，源文件保留 |
| `rename_file` | ⚠️ | 重命名/移动文件，已打开的编辑器缓冲跟着走；import/引用**不**自动改写（那是 `rename_symbol`） |
| `code_actions` | ⚠️ | 列出某位置可用的 code action（快速修复、`source.organizeImports`、`source.fixAll`）并可应用其中一条 |
| `replace_symbol_body` | ⚠️ | 按符号名整体替换声明（签名 + 函数体），不必数行号；同名多个时按 `occurrence` 选 |
| `insert_before_symbol` | ⚠️ | 在符号声明前插入文本（import、辅助函数、文档注释），不需要知道行号 |
| `insert_after_symbol` | ⚠️ | 在符号声明结束后插入文本（新函数、下一个方法），不需要知道行号 |

### run —— 执行

| 工具 | 危险 | 说明 |
| --- | --- | --- |
| `run_and_check` | ⚠️ | 跑命令 + 诊断差分：回 `introduced`/`fixed`/`remaining`/`opened`，改完代码立刻知道有没有弄坏（默认宿主子进程，`surface: "terminal"` 可走终端；`opened: 0` 表示这次差分不可信） |
| `execute_command` | ⚠️ | 在集成终端里执行，人看得见，回传输出与退出码 |
| `get_terminal_output` | | 读取捕获的输出（已去 ANSI）；`tailLines` 按行取尾，回 `lines` |
| `list_terminals` | | 列出受管终端 |
| `set_breakpoints` | | 下源码断点：`lines` 无条件；`breakpoints` 可带 `condition`（表达式为真才停）/ `hitCondition`（第 N 次）/ `logMessage`（logpoint，不暂停只打日志） |
| `clear_breakpoints` | | 清空断点（`file` 只清该文件）；断点是累积的，`set_breakpoints` 不会覆盖旧断点 |
| `debug_threads` | | 列出调试会话的线程（DAP `threads`） |
| `debug_stack` | | 当前栈帧（DAP `stackTrace`），回函数名与 `文件:行:列` |
| `debug_evaluate` | ⚠️ | 在栈帧上求值（DAP `evaluate`）。省略 frameId 时自动取第一个帧 —— 不取帧会在全局求值，局部变量全不可见 |
| `debug_scopes` | | 某个栈帧的可见作用域（DAP `scopes`），每个作用域带 `variablesReference` |
| `debug_variables` | | 展开变量容器（DAP `variables`），回名字/值/类型，子项可继续展开 |

### collaborate —— 协同（默认关闭）

| 工具 | 危险 | 说明 |
| --- | --- | --- |
| `debug_state` | | 调试会话状态与断点数 |
| `debug_start` | ⚠️ | 按 launch 配置名 / 调试器类型 / 完整配置启动调试 |
| `debug_stop` | | 停止调试 |
| `debug_continue` | | 继续执行到下一个断点（DAP continue） |
| `debug_pause` | | 暂停正在运行的线程（DAP pause） |
| `focus_editor` | | 把光标移到指定位置并居中显示 |
| `preview_url` | | 在浏览器打开本地服务地址 |
| `list_vscode_commands` | | 搜索命令 ID |
| `execute_vscode_command` | ⚠️ | 执行命令 ID，受白名单限制且每次都要人确认 |
| `show_message` | | 在通知区显示一条消息 |

## 安全模型

四道闸，默认全部收紧：

1. **工作区边界**：`vsab.security.workspaceOnly`（默认 `true`）——相对路径按工作区解析，绝对路径越界直接报错 `path escapes the workspace`。
2. **审批模式**：`vsab.security.approvalMode` = `always` / `destructive-only`（默认）/ `never`。危险工具会弹窗征求同意。也可以按调用覆盖：`tools/call` 带 `approvalMode`，或 stdio 服务器启动时给 `--approval-mode`（请求优先、设置兜底，`workspaceOnly` 不受影响）。
3. **命令白名单**：`vsab.security.commandAllowlist`，支持 `workbench.action.*` 这类通配。`execute_vscode_command` 不在名单里一律拒绝。
4. **审计**：每次调用记录时间、客户端、工具、耗时、成败，环形保留 `vsab.audit.maxEntries` 条（默认 500），面板里可查可清。

传输侧：HTTP 只绑 `127.0.0.1`，可选 Bearer token；命名管道本身就是本机 ACL 保护。

## 控制面板

面板不是摆设，它承载四件事：

- **状态**：版本、VS Code 版本、进程号、运行时长、调用总数与失败数、工作区路径
- **传输**：管道与 HTTP 的开关、实际地址、当前连接数、端口
- **安全**：审批模式、工作区限制、token 是否已设置、白名单
- **工具**：四组开关 + 每个工具的独立开关 + 实时统计（调用数、失败数、平均与 p95 延迟）

底部是审计流水，5 秒自动刷新。改任何开关都会立即写入配置并重启传输层。

## 架构

```
src/
  core/          # 工具契约、JSON Schema 校验、注册表、审计存储
  services/      # VS Code API 适配层：诊断/符号/编辑/终端/调试/命令/导航
  tools/         # 工具定义，按 sense/edit/run/collaborate 四组聚合
  transport/     # 自写 MCP JSON-RPC 分发 + 命名管道 + streamable HTTP
  ui/            # Webview 控制面板
  extension.ts   # 激活、命令、状态栏、配置监听
```

数据流：`客户端 → 传输层(NDJSON/HTTP) → rpc.handleMessage → ToolRegistry.call → 服务层 → VS Code API`。
注册表在调用前依次校验：工具存在 → 未被单独关闭 → 所属组开启 → 参数符合 schema。

## 自检

```powershell
npm run typecheck && npm run build && npm test   # 单元 + 离线 CLI（不需要 VS Code）
node scripts/e2e-check.mjs --workspace <工作区>   # 26 个只读工具的真调用（需要 VS Code 在跑）
```

先读 [docs/WHEN-TO-USE.md](docs/WHEN-TO-USE.md) 决定用哪个工具，再动手。

`e2e-check.mjs` 走的是 CLI → 命名管道 → 扩展这条真实链路，和 DSH 侧 `mcp__vscode__*` 一致；
退出码非 0 时打印失败用例的参数与前 300 字原文。写类工具不在里面跑（会改工作区）。

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run build       # esbuild → dist/extension.js
npm run package     # 打 vsix
```

按 `F5` 启动扩展开发宿主，然后 `智能体桥: 打开控制面板`。

调试协议时把日志通道打开：命令面板执行 **`智能体桥: 显示日志`**。

## 路线图

- [ ] stdio 桥接 CLI（`vsab mcp`）随扩展一起发布到 npm
- [ ] 一次性调用 CLI（`vsab call <tool> --json`），方便脚本与 CI
- [ ] 代码操作（code action）与快速修复
- [ ] 测试运行器集成（Test Explorer 结果回传）
- [ ] 多工作区同时连接

## 许可

MIT。见 [LICENSE](LICENSE)。

本项目在架构思想上受益于若干公开的 VS Code MCP 实现；代码为独立实现，未复制任何上游源文件。

## 审批模型

写操作分两档，默认 `vsab.security.approvalMode: destructive-only`：

| 档位 | 工具 | 为什么不问 |
| --- | --- | --- |
| **不问** | `apply_edit` / `propose_edit` / `replace_symbol_body` / `insert_before_symbol` / `insert_after_symbol` / `rename_symbol` / `copy_file` / `revert_file` / `create_file` / `rename_file` / `write_file` | 都是 `WorkspaceEdit` 或可撤销的文件操作，编辑器里 Ctrl+Z 能回退 |
| **要问** | `execute_command` / `run_and_check` / `execute_vscode_command` / `git_stage` / `debug_start` / `debug_evaluate` | 执行命令、改 git 索引、执行任意表达式 —— 后果不可撤销 |

`vsab.security.approvalTimeoutMs` 默认 `60000`。**超时会按拒绝处理并弹一条警告**（0.6.0 起不再静默）—— 无人值守场景里这个超时是写操作能不能用的分水岭。
