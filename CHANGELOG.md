# Changelog

## 0.7.0 — 工具使用统计（把「有没有在用」变成数字）

- 新增 `get_usage_stats`：返回本会话每个工具被调用过多少次（按次数降序），`reset=true` 先清零再返回。
- `tools/call` 在分发**前**计数，所以失败的调用也会计入（`src/core/usage.ts`，扩展激活时清零）。
- 动机：vsab 建到 50+ 个工具后，「agent 到底用没用」一直只能靠猜——现在能查。次数为 0 的常用工具说明那条工作走了 bash/python/OPS。
- 工具数 **54**（默认组 49 + collaborate 5）。

## 0.6.1 — git_changed_files 报告当前分支

- `get_changed_files` 的每个仓库结果新增 `branch` 字段（`git branch --show-current`）：agent 看改动时能直接知道在哪个分支上，不必再跑一次 `git branch`。分离 HEAD 或读取失败时字段缺省，不报错。
- 实测：`replace_symbol_body` 改 `readStatus`（scan-braces，336-360 → 336-367），`get_diagnostics` 零诊断，`npm test` 全部通过。
## 0.6.0

### 编辑类工具不再走审批（实测驱动的行为变更）

**背景**：一次真实排查发现，无人值守时 vsab 的写操作**全部不可用** —— 它们都是 `dangerous`，走 `requireApproval`，而通知在 60 秒后超时返回 `false`，agent 拿到的是 `denied by the user`，和用户真的点拒绝无法区分。于是 agent 的写入路径系统性流向 bash / python，53 个工具里写的那一半等于不存在。

- **8 个编辑类工具移除 `dangerous`**：`apply_edit` / `propose_edit` / `replace_symbol_body` / `insert_before_symbol` / `insert_after_symbol` / `rename_symbol` / `copy_file` / `revert_file`。理由：它们都是 `WorkspaceEdit` 或可撤销文件操作，Ctrl+Z 能回退，不需要事前点头。
- **保留审批的**：`execute_command` / `run_and_check` / `execute_vscode_command` / `git_stage` / `debug_start` / `debug_evaluate` —— 执行命令、改 git 索引、执行任意表达式，后果不可撤销。
- **审批超时不再静默**：超时时弹一条明确的警告（"审批超时 60s 无人响应，已按拒绝处理 —— <原因>"），返回文案也区分了「用户点了拒绝」与「超时无人响应」。

实测：降级后同一个 `replace_symbol_body` 调用从 `denied by the user` 变成直接成功（`resolvedBy: scan-braces`，323-331 → 323-332），随后 `get_diagnostics` 返回 `No diagnostics`。


## 0.5.9

### 调试推进与求值自愈

- **新增 `debug_continue`**：让停住的程序继续跑到下一个断点（DAP `continue`）。此前只能 `debug_stop`，多断点调试等于每个断点都要重建会话。
- **新增 `debug_pause`**：暂停正在运行的线程（DAP `pause`）。
- **`debug_start` 支持只给 `file`**：等价于 `type=node + program=<file>`。
- **修复 `debug_evaluate` 求值作用域**：原来不传 `frameId` 时 DAP 在全局求值，局部变量一律 `ReferenceError`（`1+1` 却能算出 2，极易误导）。现在缺省自动取第一个帧并回传 `frameId`。

实测：`i` 0 → continue → 1 → continue → 2。工具数 51 → 53。


## 0.5.8

### 条件断点 / logpoint / 清断点

之前 `set_breakpoints` 只能下无条件断点 —— 在循环里等于停 6 次，在真实调试里基本没法用。这一版：

| 能力 | 参数 | 实测 |
| --- | --- | --- |
| 条件断点 | `breakpoints:[{line:3, condition:"i === 3"}]` | 循环 6 次的脚本停在 `i=3`（`debug_evaluate "i"` → `3`，不是 0） |
| logpoint | `breakpoints:[{line:3, logMessage:"i={i}"}]` | 程序跑完不暂停（`debug_state.active === false`），消息进调试控制台 |
| 命中次数 | `hitCondition:"5"` / `"5-"` | 透传给调试器（DAP `hitCondition`） |
| 清断点 | 新工具 `clear_breakpoints`（可选 `file`） | 累积的 6 个断点 → `removed:6` → `breakpoints:0` |

端点注意：`vscode.debug.addBreakpoints` 是**累积**的，不会覆盖同位置的旧断点 —— 这也是为什么必须补 `clear_breakpoints`
（实测里调到第 3 个文件时已经堆了 6 个断点）。

默认工具数 **50 → 51**。

## 0.5.7

### 补全「看变量」（scopes + variables）

0.5.6 能读栈和单个表达式，但读不了一个对象的字段。这一版两个：

| 工具 | 机制 |
| --- | --- |
| `debug_scopes` | DAP `scopes`，回作用域名 + `variablesReference` + `expensive` |
| `debug_variables` | DAP `variables`，回 `{name,value,type,variablesReference}`，可逐层展开 |

实测（停在 `inspect(user)` 第 2 行）：`debug_scopes` → `[{name:"本地: inspect",variablesReference:1},{name:"全局",variablesReference:2,expensive:true}]`；
`debug_variables{1}` → `user = {name:'alice', age:30, tags:Array(2)}`（type Object，ref 3）；
`debug_variables{3}` → `age:30 / name:'alice' / tags:(2)['a','b'] / [[Prototype]]:Object`。

默认工具数 **48 → 50**。

## 0.5.6

### 让 agent 真的能看运行时状态（DAP 桥）

0.5.5 之后调试四件套默认可用，但只能启动/停止/设断点 —— 读不了栈和变量，「下断点」的价值只兑现了一半。
这一版补三个：

| 工具 | 作用 |
| --- | --- |
| `debug_threads` | DAP `threads`，列出线程 |
| `debug_stack` | DAP `stackTrace`，回函数名 + `文件:行:列`（不给 threadId 时取第一个线程） |
| `debug_evaluate` | DAP `evaluate`，在指定帧上求值；表达式由被调试程序执行，标 dangerous |

实测（程序真停在断点上）：`debug_threads` → `[{id:0,name:"dbg-stop.mjs [27568]"}]`；
`debug_stack` → 首帧 `add @ dbg-stop.mjs:2:15`；`debug_evaluate {expression:"a + b", frameId:0}` → `42`（number）。

默认工具数 **45 → 48**。

## 0.5.5

### 调试四件套从「默认关闭」搬到默认开启

`debug_state` / `debug_start` / `debug_stop` / `set_breakpoints` 此前注册在 `collaborate` 组，
而该组默认关闭 —— 等于「下断点、看真实运行时状态」这个能力默认根本用不了。现在归到 `run` 组：

- 默认工具数 **41 → 45**；全开（四组）仍是 50。
- `--groups sense,collaborate` 给 27 个（原 31），调试四件套不再属于 collaborate。
- 离线目录断言同步：默认 45、分组 27、collaborate 仍隐藏 `execute_vscode_command`。

## 0.5.4

### 补上「按名字找符号」的入口，并修掉重命名定位错位

`search_symbols` 一直是文本搜索，README 却写成「类比 Ctrl+T」。新增 `workspace_symbols` 走
`vscode.executeWorkspaceSymbolProvider`，并处理语言服务按需初始化的问题（冷窗口首调为空时，
自动打开一个 `src/**` 源文件、等索引建好再重试）。

`rename_symbol` 现在支持直接用 `symbol`（含 `Class.member`）定位。此前只能由调用方把 line/column
指到标识符上，而 `SymbolSpan.startLine` 是 1 起、`lineAt()` 要 0 起，内部 `+1` 一次就把位置推到空行，
语言服务于是一律回「无法重命名此元素」—— 那是错位的假象，不是不可重命名。

默认工具数 40 → **41**。

## 0.5.3

### `mcp` 子命令也认 `--approval-mode`

0.5.2 让审批模式能随 `tools/call` 请求走，但那只对 `call` 子命令有用 ——
`mcp` 把客户端的帧原样转发，而客户端（DSH 的 mcp-client 之类）不会自己加这个字段，
于是「经 MCP 批量写」还是卡在编辑器的审批提示上。现在 `mcp --approval-mode never`
会把该模式附在每个转发帧里；编辑器侧仍是「请求优先、设置兜底」，`workspaceOnly` 照旧生效。

实测（同一份配置 `destructive-only`，同一个危险工具 `apply_edit`）：

| 启动方式 | 结果 |
|---|---|
| `mcp --workspace <dir>` | 60150 ms 后 `tool apply_edit was denied by the user`（无人点审批） |
| `mcp --workspace <dir> --approval-mode never` | **167 ms** 返回 `applied: true`，文件已改 |

生成的客户端配置（`config --format yaml|json`）**不会**自动带这个参数 ——
默认应当是要人确认；需要无人值守的客户端自己加。

## 0.5.2

### 请求级审批模式：脚本化写操作不必改用户设置

`tools/call` 现在接受请求级 `approvalMode`（`always` / `destructive-only` / `never`），覆盖一次
`vsab.security.approvalMode`；CLI 对应新增 `--approval-mode`。此前审批模式只能从 VS Code 设置读，
写类工具的自动化回归要么弹窗等人点、要么先改用户设置再改回来。`never` 仍然不能绕过工作区边界
（`workspaceOnly`）与只读校验。

### 符号工具首次调用不再误报「没有符号信息」

`executeDocumentSymbolProvider` 对扩展宿主从未解析过的文件第一次返回空数组、第二次才答。
`insert_before_symbol` / `insert_after_symbol` / `replace_symbol_body` 的第一次调用因此报
「文件没有符号信息」，同一文件第二次调用却成功。现在空了会等 400ms 重试两次再报错。

### 新增写类工具的端到端沙箱回归

`npm run e2e:write` 在 `work/tmp/e2e-write-sandbox` 建一次性 git 仓库，13 步覆盖
`create_file` / `apply_edit` / `copy_file` / `rename_file` / `insert_before_symbol` /
`insert_after_symbol` / `replace_symbol_body` / `git_stage` / `git_stage(unstage)` /
`get_changed_files` / `revert_file`，外加两个负向用例（拒绝覆盖、`oldText` 未命中时不落半截）。
每步断言磁盘内容，结束删沙箱。写类工具此前只有手工验证。

### 修 `scripts/e2e-check.mjs` 的默认工作区

原用 `process.cwd()` 当工作区，而 npm 在包目录里执行脚本，于是 `projects/vsab/src/services/git.ts`
被拼成 `projects/vsab/projects/vsab/src/...`，`get_references` / `get_blame` 假失败。
默认值改为仓库上两级（含 `projects/vsab` 的那层，即 VS Code 实际打开的工作区）。

## 0.5.1

### `search_symbols` 支持 `kind` 过滤

`search_symbols{query:"Registry", kind:"Class"}` 只回类/接口那一个类型。
符号 provider 的 query 只匹配名字、不认类型，所以过滤必须发生在拿到结果之后 —— 过滤后的条数才是真实条数，
而不是「provider 返回 50 条、过滤完剩 3 条」这种假总量。

### 三个只有实机才暴露的 bug

1. **`code_actions` 在 e2e 里叫成了 `get_code_actions`** —— 工具真名是 `code_actions`（edit 组）。
   50 个工具的名字全靠手抄，第一版自检脚本就抄错了一个：这类错误只有真调才会暴露，静态检查看不见。
2. **`get_git_diff` 不给 `file` 时直接失败**：`repoFor()` 从工作区根 `rev-parse`，而根常常不是仓库（本项目就是），
   于是这个最该在嵌套布局下工作的工具反而第一步就报错。改成扫候选仓库（深度 ≤2，和 `get_changed_files` 一致），
   回 `{repos:[...]}`，只列真正有差异的仓库。
3. **`execute_command` 抛 `Cannot read properties of undefined (reading 'then')`**：
   `TerminalShellExecution.exitCode` 在部分 VS Code 构建上是 `undefined`，直接 `.then()` 就把一条能跑的命令判成失败。
   改成「有 exitCode 就等它，没有就等 reader 结束」，并与 timer 一起 race。

### 新增 `scripts/e2e-check.mjs`：一条命令验 26 个只读工具

```powershell
node scripts/e2e-check.mjs --workspace C:\Users\SGY666\Desktop\Note11Tpro
```

它逐个真调 `dist/cli.js call`，所以走的是 CLI → 命名管道 → 扩展 → 回包的同一条链路，
和 DSH 侧 `mcp__vscode__*` 一致。失败时打印该用例的参数与前 300 字原文，退出码非 0。
写类工具（`apply_edit` / `create_file` / `git_stage` / `rename_symbol` …）会改工作区，不在脚本里跑，在源码注释里列了清单。
「No diagnostics」这类空结果文案不算失败（`EMPTY_OK` 白名单）。

## 0.5.0

### 新增工具（4）

| 工具 | 组 | 用途 |
|---|---|---|
| `get_call_hierarchy` | sense | 谁调用它（`incoming`）/ 它调用谁（`outgoing`），跨文件结构化 |
| `get_signature_help` | sense | 光标处调用的参数列表与当前参数位置 |
| `get_document_links` | sense | 文件内可跳转链接，含相对链接解析 |
| `git_stage` | edit ⚠️ | 暂存 / 取消暂存路径，走审批 |

工具总数 36 → **40**（sense 21 / edit 15 / run 4；collaborate 9 默认关）。

### 定位规则收口 + 三处实机才暴露的问题

1. **`locatePosition()` 统一「符号名 → 位置」**：hover、call hierarchy、signature help 共用一条规则 ——
   声明首列是 `export` 不是标识符，必须按名字 `indexOf` 或跳过声明关键字，否则三者都在空结果里打转。
2. **`executeLinkProvider` 按语言不同**：TS 文件返回 0（TS 语言服务不注册 link provider），Markdown 才有；
   且 Markdown 相对链接以 root-relative Uri（`\badge\x.svg`）返回，Windows 上被当成绝对路径 ——
   必须按文档 URI 解析，否则每条相对链接都变成裸片段。
3. **读与写索引分两个工具**：`get_changed_files` 只读，`git_stage` 改 index，默认 `dangerous` 走审批；
   `git_stage` 的 `repo` 直接当目录交给 `git -C`，所以嵌套仓库（`work/tmp/x`）也能定位。

## 0.4.0

### 新增工具（2）

| 工具 | 组 | 用途 |
|---|---|---|
| `get_symbol_documentation` | sense | 符号的 hover 文档 + 定义/类型定义位置；按符号名或行号定位 |
| `get_changed_files` | sense | 工作树改动清单，跨嵌套仓库扫描，带 `kind` 分类与每仓库计数 |

工具总数 34 → **36**（sense 18 / edit 14 / run 4；collaborate 9 默认关）。

### 三处都是实机才暴露的

1. **不能假设工作区根是 git 仓库**：`git rev-parse --show-toplevel` 在 `Note11Tpro` 根直接失败
   （该目录装着多个 checkout）。改为扫深度 ≤2 的候选仓库，返回 `repos[]`；找不到仓库、全部干净
   两种情况都在 `note` 里明说，不再让调用方靠空数组猜。
2. **hover 必须落在标识符上**：`SymbolSpan` 没有 nameRange，声明范围从列 0 起算，provider 在该列
   一律返回空。改为取声明首行、按符号名 `indexOf` 定位列；`line` 模式默认列也跳过
   `export/async/function/const…` 关键字。
3. **`typeDefinitions` 会喷 20+ 条 `lib.es2015.*.d.ts`**：截断到 8 条并在 `note` 里报总数。

## 0.3.0

### 新增工具（9）

| 工具 | 组 | 用途 |
|---|---|---|
| `get_diagnostics_for_symbol` | sense | 只取某符号范围内的诊断，回答"这个函数有没有错" |
| `restart_language_server` | sense | 重启语言服务器，改配置后不用手点 |
| `get_git_diff` | sense | 未暂存/已暂存补丁 + added/removed；无差异时给 `emptyReason` |
| `get_blame` | sense | `git blame --line-porcelain` 解析为 line/sha/author/time/summary |
| `list_conflicts` | sense | 扫描工作区内全部嵌套仓库（深度 ≤2）的未解决合并冲突 |
| `replace_symbol_body` | edit | 按符号名替换整个声明体（花括号配平扫描，兼容默认参数与字符串里的 `}`） |
| `insert_before_symbol` / `insert_after_symbol` | edit | 在符号前后插代码，回报 `atLine`/`insertedLines` |
| `copy_file` | edit | 文件复件（`to` 必填、`overwrite` 可选、回报 `bytes`） |

工具总数 25 → **34**（sense 16 / edit 14 / run 4；collaborate 9 默认关）。

### 修复（实机才暴露的三处）

1. **符号体解析不能依赖 provider 范围**：本工作区 `executeDocumentSymbolProvider` 返回扁平顶层
   `SymbolInformation`（只有 `selectionRange`、没有成员）。改为花括号配平扫描（`scan-braces`）+
   无体声明扫描（`scan-statement`），成员走两级查找。实测 `tricky`（参数默认值 + 字符串里的 `}`）
   与 `Box.grow` 都正确。
2. **git 仓库探测**：`vscode.git` 只扫 depth 1，`projects/vsab` 在 depth 2 → blame/conflicts 落到
   错误的 repo。改为 `git rev-parse --show-toplevel` 直连 + 自扫目录找 `.git`。
3. **`insert_around_symbol` 这个工具名不存在**：真实注册的是 `insert_before_symbol` 与
   `insert_after_symbol` 两个独立工具。按单数名字调用会得到 `unknown tool`（已实测确认）。

### 构建与测试

- `npm run typecheck` 通过；`npm run build` → `[vsab] inlined 34 tools`。
- `npm test` 34 条断言（工具数守卫 34）、`npm run test:cli` 11 条。
- 实机验证：`doctor` → `server 0.3.0` / `tools: 34 available`；
  `get_blame` 返回 `afa1be4f / 2026-12-09`；`get_git_diff` 返回真实补丁（`added:2, removed:1`）；
  `list_conflicts` 扫到 4 个嵌套仓库（`dsh-web-host`、`xaga-root-research`、`13R_tmproot/*` 等）；
  `insert_before_symbol`/`insert_after_symbol` 分别落到 `atLine 1` 与 `atLine 10`。

## 0.2.1

三个小口子，都是「列表太长、只看关键」的场景。

### 改进

- `get_diagnostics` 支持 `codes`（按诊断码，如 `["2322"]`）与 `query`（按消息文本，忽略大小写）过滤：
  项目级几百条诊断可以收敛成"只看这一类错误"。过滤在计数之前生效，`total` 也按过滤后算。
- `get_terminal_output` 支持 `tailLines`：按行取最后 N 行，长日志的结尾结论不会被字节截断劈开；返回值新增 `lines` 报实际行数。
### 修复

- `run_and_check` 的 `files` 之前用静默打开的方式揭示文件：文档进了 `workspace.textDocuments`，
  但语言扩展只在文件真的出现在编辑器里时才激活，于是差分恒为空——这是最坏的"假通过"。
  现在改用 `vscode.open`（等价用户点击打开），并在 `scope.opened` 报出本次揭示的文件数。
  实测同一文件：静默打开 `opened 1 / introduced 0 / settled 6600`，`vscode.open` 后
  `opened 1 / introduced 1 / settled 3400`。

### 说明

- 多根工作区：确认按管道归属——每个 workspace folder 有独立的 RpcHost 与 `workspaceFolder` 上下文，
  客户端连到哪个根就受哪个根的工作区边界约束，不是靠"活动编辑器猜"。

## 0.2.0

核心是「改完自己验收」：新增 `run_and_check`，把「跑命令」和「诊断差分」合成一次调用，让智能体在改完代码后立刻知道
自己引入了哪些错误、清掉了哪些。实机接通过程中挖出四个真实缺陷，全部修在本版。

### 新增工具 `run_and_check`

- 一次调用完成：跑命令（默认宿主子进程，`surface: "terminal"` 可改走集成终端供人看）→ 等语言服务刷新 →
  对 `files` 或 git 变更集做诊断快照 → 返回 `exitCode`、`introduced`、`fixed`、`remaining`。
- 三段差分按 `severity|file|line|col|code|message` 做键，同一行内容变化算新诊断。
- 命令失败不等于改错：`note` 区分「退出码非 0（诊断只反映当前状态）」与「成功且没有新增诊断」。

### 修复（实机才暴露的四个）

- **破坏性确认会永久挂起**：`destructive-only` 模式下任何 `dangerous: true` 工具都要人工确认，而 `requireApproval` 用的是
  非模态通知——没人点就永不 resolve，客户端只看到超时。现在 `run` 组交给 `hardGate()` 独占判定（它已经检查过命令文本），
  其余危险工具走 `security.approvalTimeoutMs`（默认 60000，0 表示无限），超时记录日志并返回拒绝。
- **`cwd` 解析到 VS Code 安装目录**：extension host 的进程 cwd 是 `...\Microsoft VS Code`，相对路径的 `node foo.mjs` 直接
  `Cannot find module`。现在默认 `cwd` 取工作区根（`defaultCwd`），显式 `cwd` 仍优先。
- **诊断只对「被编辑器拥有」的文件存在**：未打开、又不在任何 tsconfig 里的文件，语言服务一条诊断都不报，于是 `introduced`
  永远是空——最坏的一种「假通过」。现在采样前把 `files` 逐个在编辑器里以 preview 方式揭示（最多 8 个），不存在的先建空文件。
- **外部写盘到诊断刷新之间有延迟**：`settleMs` 之外加了自动追等——快照与 `before` 完全相同时继续每 400ms 重采，最多再等 5000ms，
  `scope.settledMs` 报出实际等待。默认等待从 1200 提到 2500。

### 构建与测试

- `npm run test` 34 条断言、`npm run test:cli` 通过；`npm run build` 输出 `[vsab] inlined 34 tools`。
- 冷启动实测 21.3 / 26.5 / 27.0 / 28.0 / 31.2 / 48.2 / 51.4s 波动很大，`doctor --spawn-timeout 120000` 加最多 3 次重试是可靠组合。
- 打包 96.45 KB / 11 files；`doctor` 报 `server 0.2.0, tools 25 available`。

## 0.1.9

照上游 Scout 报告补能力，但每条都做成上游没有的形状：读取类工具全部走 `workspace.fs`（远程/虚拟工作区行为一致）、
搜索结果公开 `filesScanned`（"搜了哪些"透明）、结果预算对 JSON 单独处理（不产出断裂 JSON）。

### 新增工具（8）

- 读取：`list_directory`（递归、跳过 17 个重目录、目录带 `/`）、`find_files`（默认排除 node_modules/.git/dist 等，`includeHeavy` 放开）、
  `search_files`（文本/正则 → 文件:行:列 + 预览 + filesScanned）、`get_file_info`（存在性/类型/大小/行数/语言/脏缓冲/mtime）、
  `read_files`（一次读多个文件或片段，按字符预算截断）
- 编辑：`create_file`（父目录自动建、默认拒绝覆盖已存在文件）、`rename_file`（脏缓冲直接拒绝，防旧缓冲写回旧路径）、
  `code_actions`（quick fix / `source.organizeImports` / `source.fixAll`，可应用首选动作或按 title 指定）
  · `source.*` 实测不走 code action provider（TS 语言服务只给 quickfix/refactor），工具自动回退到
  `editor.action.organizeImports` / `editor.action.fixAll`，改动落在编辑器缓冲（不自动保存）

### 横向改进

- 结果字符预算 40000（`vsab.limits.maxResultChars`）：纯文本保留头 60% + 尾 40% 并报出丢弃量；结构化 JSON 改为合法的
  截断对象 + `preview`，不再把 JSON 从中间拼断。
- 危险命令硬门控（`vsab.security.allowDangerousCommands`）：`rm`/`dd` 按参数解析（`rm -rf build` 放行、`rm -rf /`、`~`、`*`、盘中根拦截），
  `format C:`/`mkfs`/`taskkill /f`/`Remove-Item -Recurse -Force`/`git push --force`/`fastboot flash`/`adb shell rm -rf`/fork bomb
  一律强制人工确认，`security.approvalMode: never` 也绕不过。
- `read_file_range` 单次上限 1MB → 36000 字符，与预算协同，避免大文件读取被整体替换成 preview。

### 构建与测试

- `npm run test` 33 条断言（新增预算/硬门控 5 条、工具数守卫 33）、`npm run test:cli` 11 条，`tsc --noEmit` 0 错。
- `npm run build` 输出 `[vsab] inlined 33 tools into the CLI catalog`。
- 冷启动实测 21.1s（重试逻辑上线后）；`--new-window` 在残留实例下仍会被静默转发，先关 Code.exe 再 doctor。

## 0.1.8

修的是「磁盘与编辑器缓冲不一致」这条真实的数据丢失路径：别的工具（或你手写脚本）在编辑器外改了文件，VS Code 仍然拿着旧缓冲、还报 `isDirty: false`，于是智能体基于旧文本生成补丁，落盘时把别人的改动静默覆盖。

### 新增

- `revert_file` 工具：让编辑器丢弃内存缓冲、重新读盘。文件没在编辑器里打开时直接说明「读到的就是磁盘内容」；缓冲有未保存改动时默认拒绝，`force: true` 才丢弃。
- `read_file_range` 返回 `diskChanged` 字段：文件在编辑器外被改过、而缓冲仍是旧的，就置 `true`，并在 `note` 里指向 `revert_file`。判定依据是磁盘 `mtime`/`size` 变化后再比对磁盘字节与缓冲文本，正常读取只多一次 `stat`。

### 改进

- `apply_edit` / `propose_edit` 的漂移拒绝文案改为中文，并明确要求重新读取再生成修改（原来是一句英文 `files changed since the patch was built`，智能体容易原地重试）。

### 构建与测试

- 测试替身补 `workspace.fs.stat/readFile/writeFile`、`__freezeMockDoc`（冻结缓冲以模拟外部写盘）与 `workbench.action.files.revert`。
- 新增 4 项断言：首次读取不误报、外部写入后标记 `diskChanged`、`revert_file` 报告重载、重载后内容与磁盘一致。`npm run test` 45 项、`npm run test:cli` 11 项全过，`npx tsc --noEmit` 0 错。

## 0.1.7

只改文案、不改行为的版本：把面向人的界面与说明全部中文化，让中文用户在编辑器、命令面板、MCP 客户端与仓库页上看到一致的表述。

### 中文化

- 扩展元数据：`displayName` 改为「VSCode 智能体桥」，`description` 改为中文说明（原来是一整句英文）。
- 命令面板：五个命令的标题与分类前缀由 `Agent Bridge` 改为「智能体桥」，例如「智能体桥: 打开控制面板」。
- 状态栏、通知、审批弹窗、输出通道名、Webview 面板标题与页头、diff 预览标题、`show_message` 通知前缀、启动失败提示全部中文。
- 15 个 MCP 工具的 `title`、`description` 与全部参数说明改为中文；参数名、枚举值、JSON Schema 结构保持不变，已写的调用代码无需改动。
- 关闭分组时的提示改为中文（指出分组名与 `vsab.tools.<组>` 设置），CLI `--help` 首行改为中文。
- README 与 DESIGN 中残留的英文命令名同步为「智能体桥: …」；LICENSE 的版权行保留英文原名。

### 构建与测试

- 测试 mock 补齐 `TabInputTextDiff`、`window.tabGroups` 与 `onDidChangeTerminalShellIntegration`，去掉 esbuild 的 `import-is-undefined` 警告。
- `npm run test` 39 项、`npm run test:cli` 11 项全过；`npx tsc --noEmit` 0 错。

## 0.1.6

一次以「找问题而不是加功能」为目标的全面审查：传输层、服务层、工具层、扩展入口逐条修复，并补了十余条回归断言。

### 修复 — 传输层（管道）

- 单帧超过 8 MB 现在回 `-32700` 并优雅 FIN。此前只对「无换行的残留缓冲」生效，带换行的超大帧照常解析；而且 `destroy()` 会丢掉已缓冲的响应，客户端只能看到连接重置。
- 每个连接的并行请求上限 8，超出的排队；客户端不读导致待写字节超过 8 MB 时丢弃该连接。此前 `tools/call` 可无限并行压到扩展进程，慢客户端让写缓冲无界增长。
- `start()` 幂等；已存在活实例时在所有平台都报 `another bridge instance is already listening on …; close the other VS Code window for this folder first`。此前 Windows 只会得到一个没有上下文的 `EADDRINUSE`，非 Windows 的双实例会互相 `unlink` 对方的 socket。
- 非 Windows 首次启动会创建 socket 父目录（`~/Library/Application Support/…`、`~/.local/share/…`），此前直接 `listen ENOENT`，macOS/Linux 上功能全不可用。
- 大小写折叠只在 Windows 生效：Linux 上 `/home/u/Repo` 与 `/home/u/repo` 不再共用一个通道（此前第二个窗口会抢走 socket，工具在错误的工作区执行）。
- 连接错误只在启动阶段 reject；监听成功后的运行期错误改为记日志，不再被已 settle 的 Promise 静默吞掉。
- 超长行缓冲按字节判定。此前 `setEncoding` 后按 UTF-16 码元计数，8 MB 承诺在 CJK/emoji 下缩水到 1/3。
- 背压判定不再把大帧误判为「客户端不读」：`socket.write()` 对任何大帧都返回 `false`，此前 9 MB 响应会被直接断开（客户端收到 0 字节）。现在只有 15 秒内等不到 `drain` 才判定停读并断开。
- `start()` 与 `stop()` 交叉调用不再泄漏监听：`stop()` 会先等 `start()` 收尾。此前 stop-during-start 会留下孤儿 listener，之后任何 `start()` 都报「已有实例在监听」。
- 每个连接的排队请求上限 1024，超出回 `-32603`（`too many queued requests`），避免慢消费方无限排队。

### 修复 — 传输层（HTTP）

- 早期拒绝（400/401/403/404/405/413）改为**排空请求体**而不是关闭连接。此前未读字节留在 keep-alive socket 上，客户端在同一连接发的下一个请求永远挂死；改成关闭连接又会让 413 在大请求下被读成重置（表现为 flaky）。
- 请求体超过 8 MB 回 413 且必定有响应。此前 `req.destroy()` 之后等 `end` 永不触发，请求直接挂死。
- `Origin` 存在但未配置 token 时回 403：任意网页不能借浏览器驱动本地工具（工具集里包含 `execute_command`）。
- CORS 只回显具体 `Origin` 并带 `Vary: Origin`，不再发 `*`。
- 401 带 `WWW-Authenticate`，405 带 `Allow`，GET 与其他方法行为一致（此前 GET 有提示、其它方法空响应）。
- 路径按 `URL.pathname` 比较，`/mcp?session=…` 不再 404。
- 请求体 JSON 解析失败回 400 / `-32700`；分发异常回 500 但保留请求 id（此前回 `id: null`，客户端只能等到自己超时）。
- `stop()` 关闭 keep-alive 空闲连接。Node 18 上 `server.close()` 会一直等它们，收不到回调。
- 起停竞态与管道同样处理（`start()` 幂等，`stop()` 先等 `start()`），配置热更新期间不会并发起服。
- 403 响应也带 CORS 头：缺少它们时浏览器只报一个不透明的 CORS 错误，属于本地请求的那句「设置 `vsab.http.token`」提示根本显示不出来。
- 多根窗口可用新配置 `vsab.http.workspace` 指定 HTTP 传输服务哪个根（此前固定第一个根，且没有任何说明）。与管道不同，HTTP 只有一个根，其余根仍走管道。

### 修复 — JSON-RPC

- 通知永不回复，`id: null` 按通知处理。此前 `ping` 对 `id: null` 回结果、`logging/setLevel` 却不回，同一份语义自相矛盾。
- 空 batch 回 `-32600`；batch 中的非对象项单独回 `-32600` 而不让整批崩掉；字符串 body 回 `-32700`，`null`/标量 body 回 `-32600`。
- 内部错误保留请求 id。此前回 `id: null`，调用方永远 pending。
- 协议版本白名单去掉未实现的 `2024-11-05`：它的 HTTP 传输是 SSE 双端点，本服务没有实现，声明支持会让老客户端协商成功后启动失败。
- `notifications/cancelled` 现在真的取消：按 `client|id` 找到对应 `AbortController`，注册表在开始前/审批后/执行中检查 `signal`，`execute_command` 走进程树 kill。此前取消是空操作，命令与写盘照跑。
- batch 中单项抛错只影响该项，其余响应照常返回。此前一个异常让整批响应全丢。

### 修复 — CLI

- 帧读取不再因空行或坏行永久失聪：跳过并继续。此前遇到非 `{` 开头的行直接 return 且保留坏缓冲，之后所有请求都被丢掉；stdin 缓冲超过 8 MB 会丢弃并告警。
- 参数错误统一 `exit 2`：未知命令、`--workspace` 吞掉下一个 flag、`--json` 不是对象。此前这些情况打印 help 后 `exit 0`，坏配置看起来像成功。
- 与扩展的通道异常关闭时打印明确原因并 `exit 1`；`doctor` / `list` 在服务器报错时 `exit 1` 并打印原因（此前仍是 `exit 0`）。
- 带 `Content-Length` 的帧改为按状态机重组：头与空行被拆到两次写（`\r\n\r\n` 断开、只差最后一个换行、纯 `\n\n` 头）都能正确拼接。此前拆开的头被当坏行丢弃，body 还粘到下一条消息上，握手永久丢失。
- 声明长度超过 8 MB 的帧直接丢弃并告警，不再为一个 `Content-Length: 100000000` 无限等待。

### 修复 — 编辑与终端

- `propose_edit` 在 diff 打开期间文档被改动时拒绝应用并提示重跑（版本快照比对）。
- 同一文件的多个 spec 顺序累积计算，不再互相覆盖。
- `startLine` / `endLine` 越界抛错而不是静默 clamp；`read_file_range` 的行号参数改为 `integer, minimum 1`。
- 保存只保存本次编辑涉及的文件。此前 `saveAll` 会把工作区所有脏文档一起保存。
- `execute_command` 的 `cwd` 做工作区边界检查；同一终端串行执行；新建终端等待 shell integration 最多 3 秒；超时按进程树 kill；保留 `ENOENT` / `EACCES` 等原始错误（此前只读 `code`/`killed`，错误全变成空输出）。
- `read_file_range` 单次响应上限 1 MB，超出即截断并在 `note` 里说明、返回 `truncated: true`。此前一次请求可以把整个大文件塞进一条帧。
- diff 审阅结束只关闭自己打开的那个 tab。此前无条件关活动编辑器，会关掉用户正在看的文件。

### 修复 — 符号与诊断

- 工作区外的绝对路径不再被拼成 `<root>/C:/other/x.ts`（`path.isAbsolute` 先行判断）。
- `includeDeclaration: false` 按位置过滤声明，不再假设 LSP 把声明排在结果第一位。
- 签名帮助的 `activeSignature` 越界不再抛 `TypeError`。
- 诊断统计把每个被检查文件都计入 `filesChecked`（此前只数有诊断的文件，没有诊断时永远显示 0）。

### 新增 — 回归测试

- 管道：双实例拒绝、超大帧 `-32700`、大小写行为的平台差异。
- HTTP：413、403、无 Origin 的正常请求、坏 JSON 400、拒绝后同一连接的下一个请求仍可用、keep-alive 复用。
- 协议：不支持的版本回退、内部错误保留 id、通知不回复。
- CLI：未知命令 `exit 2`、flag 不会被吞、`--json` 拒绝非对象、没有桥时 `doctor exit 1`、header 跨 chunk 重组的三种分片形态。
- 管道新增：9 MB 单响应完整送达、stop-during-start 不留监听、batch 部分失败仍返回其余项、`read_file_range` 1 MB 截断。
- HTTP 新增：403 仍带 CORS 头。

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
