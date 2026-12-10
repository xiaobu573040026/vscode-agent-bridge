# vsab 状态与关键实现记录

更新时间：2026-12-10 13:12（Asia/Shanghai）
版本：0.5.4（扩展）+ DSH profile 内 `dsh-vsab-bridge` bundle（手工同步 `lib/cli.cjs`）

## 一、当前可用状态（诚实分级）

| 能力 | 状态 |
|---|---|
| DSH 侧 `mcp__vscode__*` 工具可见 | 已修复并验证（默认 **41**，collaborate 组默认关；4 组全开 50） |
| 端到端实调·只读 | 已修复并验证（`npm run e2e` → **26/26**，走 CLI → 管道 → 扩展同一条链路） |
| 端到端实调·写类 | 已修复并验证（`npm run e2e:write` → **13/13**，沙箱建一次性 git 仓库，用例结束删掉） |
| 冷启动自动拉起 VS Code | 已修复并验证（22–34s；`--spawn-timeout` 默认 90s + 30s 重发、最多 2 次） |
| 结果字符预算（默认 40000，头 60%/尾 40%） | 已修复并验证（`vsab.limits.maxResultChars`） |
| 危险命令硬门控（9 类 + rm/dd 解析） | 已实现并单测验证（`vsab.security.allowDangerousCommands`） |
| 请求级审批模式（0.5.2） | 已实现并实调验证（`approvalMode` 随请求；CLI `--approval-mode`） |
| 符号工具对冷文件的首次调用（0.5.2） | 已修复并实调验证（provider 首答为空 → 等 400ms 重试两次） |
| 对标上游 Scout 报告的其余能力 | 19 项已落地（见 `docs/UPSTREAM-COMPARISON.md`），其余为低收益项 |

工具分组实数（4 组全开 49）：sense 21 / edit 15 / run 4 / collaborate 9；默认（collaborate 关）**40**。

## 二、本轮新增/修改

### 新增工具（9）

| 工具 | 组 | 解决什么 |
|---|---|---|
| `list_directory` | sense | 结构化看目录（递归、跳过 node_modules/.git/dist 等 17 个重目录、目录带 `/` 后缀） |
| `find_files` | sense | glob 找文件，尊重 `files.exclude`，默认排除重目录（`includeHeavy:true` 可放开） |
| `search_files` | sense | 全工作区文本/正则搜索，返回 文件:行:列 + 预览，并回报 `filesScanned` |
| `get_file_info` | sense | 存在性/类型/大小/行数/语言/是否脏缓冲/mtime，决定"要不要读"之前先看它 |
| `read_files` | sense | 一次读多个文件或片段，按字符预算截断并明确提示收窄方式 |
| `create_file` | edit | 新建文件（父目录自动建）+ 在编辑器打开；默认拒绝覆盖已存在文件 |
| `rename_file` | edit | 磁盘重命名/移动，脏缓冲直接拒绝（防止旧缓冲写回旧路径） |
| `code_actions` | edit | 列出并应用 quick fix / `source.organizeImports` / `source.fixAll`，补 import 不再靠猜 |
| `get_diagnostics_for_symbol` | sense | 只取某符号范围内的诊断（`includeChildren` 可选），回答"这个函数有没有错" |
| `restart_language_server` | sense | 重启语言服务器（`typescript.restartTsServer` 等），改配置后不用手点 |
| `get_git_diff` | sense | 未暂存/已暂存补丁 + added/removed 统计；无差异时给 `emptyReason`（区分已 staged 与文件未跟踪） |
| `get_blame` | sense | `git blame --line-porcelain` 解析为 line/sha/author/time/summary |
| `list_conflicts` | sense | 扫描工作区内全部嵌套仓库（深度 ≤2）的未解决合并冲突 |
| `replace_symbol_body` | edit | 按符号名替换整个声明体（花括号配平扫描，兼容默认参数与字符串里的 `}`） |
| `insert_before_symbol` / `insert_after_symbol` | edit | 在符号前后插代码，回报 `atLine`/`insertedLines` |
| `copy_file` | edit | 文件复件（`to` 必填、`overwrite` 可选、回报 `bytes`） |

### 横向改进（对全部工具生效）

- `src/core/registry.ts`：`DEFAULT_RESULT_BUDGET = 40000` 字符预算；纯文本走头 60%+尾 40% 拼接并报出丢弃量；
  **结构化结果（JSON）不做中段拼接**（那会产出非法 JSON），改为"截断对象 + preview + 收窄指引"。
- `src/core/registry.ts`：危险命令硬门控。`rm`/`dd` 用参数解析（`rmReason`/`ddReason`）而不是一条贪心正则：
  `rm -rf build` 放行、`rm -rf /`/`~`/`*`/`.`/盘符 强制确认；`format C:`、`mkfs`、`taskkill /f`、
  `Remove-Item -Recurse -Force`、`git push --force`、`fastboot flash`、`adb shell rm -rf`、fork bomb 全部拦截。
  **命中即强制 `requireApproval`，`security.approvalMode: never` 也绕不过**（开关：`vsab.security.allowDangerousCommands`）。
- `src/services/fsview.ts`：`findFiles` 默认 `heavyExclude()`（`**/{.git,node_modules,dist,...}/**`）。
- `src/tools/edit.ts`：`MAX_READ_BYTES` 1MB → 36000 字符，与 registry 预算协同（否则超大单文件会被换成"只有 preview"）。
- `src/extension.ts`：`applyLimits()` 在 activate 与配置变更时注入 `maxResultChars` / `allowDangerousCommands`。
- `test/smoke.ts`：新增 5 条断言（`clipResult` 头尾保留与短结果不动、7 个危险命令全命中、5 个常见命令不误伤）+ 工具数守卫 34。

## 三、根因（六个，都曾让链路静默失败）

### 根因 1：冷启动被残留 Code.exe 吞掉请求

`--new-window <folder>` 在已有主实例时是**次实例**：请求被转发、进程立刻 exit 0，主实例不打开该 folder、
扩展不激活、管道永不出现。实测：残留 4 个 Code.exe 时 spawn 返回 exit 0、管道 180s 不出现；
清干净后 21–31s 出管道（VS Code 1.149.0 / Electron 冷启动本身就要这么久）。

修复（`src/launch.ts`）：`DEFAULT_TIMEOUT_MS` 60000→90000；新增 `DEFAULT_RETRY_MS=30000`、`DEFAULT_MAX_LAUNCHES=2`；
`EnsureOptions` 增 `retryEveryMs`/`maxLaunches`，`ensureChannel()` 外层 for 循环（`launchOnce()` → `waitForChannel()`，
失败且仍有预算则等一轮再来）；`src/cli.ts` 的 `--spawn-timeout-ms` 缺省同步 90000。

### 根因 2：bundle 的 `cordis.patch.yml` 只登记 row，不挂载

`- insert:` 声明的 row 会被 `plugin_manager list_bundles` 与 `Config/listConfigs` 看到，但 loader 从不实例化：
`node.exe ... cli.cjs mcp` 进程为零、工具不出现。只有写进 `~\.dsh\profiles\desktop\cordis.patch.yml` 的 row 才挂载。

修复：把同一 row 追加进 profile 的 `cordis.patch.yml`（备份 `cordis.patch.yml.bak-vsab-mcp-20261208`，11593 字节），
再 `plugin_manager set_bundle`（disable→enable）令 profile 重建 MCP client。

生效 row：

```yaml
- id: vsab-bridge
  name: "@deepseek-ai/dsh-mcp-client"
  disabled: false
  config:
    serverName: vscode
    transport: stdio
    command: 'C:\Program Files\nodejs\node.exe'
    args: ['C:\Users\SGY666\Desktop\Note11Tpro\work\dsh-vsab-bridge\lib\cli.cjs', 'mcp', '--workspace', 'C:\Users\SGY666\Desktop\Note11Tpro']
    toolCallTimeoutMs: 120000
    startupTimeoutMs: 45000
    failOnStartupError: false
    reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 }
```

### 根因 3：`findFiles` 不带 exclude 会把 node_modules 当搜索结果

VS Code 的默认 `files.exclude` 不含 `node_modules`，所以 `**/*.md` 的前 12 条全是依赖 README。
修复：`heavyExclude()` 默认排除 17 个重目录，返回体带 `excludedHeavy`。

### 根因 4：结果预算把 JSON 截成非法文本

中段拼接对 JSON 是破坏性的（模型拿到 `{"file":"a.ts",…[已截断]…}` 无法解析）。
修复：`ToolRegistry.clip()` 检测首字符 `{`/`[`，超预算时返回合法截断对象（`truncated/originalChars/budget/preview/note`）。

### 根因 5：`executeDocumentSymbolProvider` 只返回扁平顶层符号，没有声明范围

本工作区（`Note11Tpro` 作 workspaceRoot、`projects/vsab` 才是 TS 项目）下，该命令返回的是
**顶层 `SymbolInformation`（只有 `selectionRange`，没有 `range`，也没有成员）**。后果：
按 `selectionRange` 末尾推断函数体结束位置会截断或越界；`Box.grow` 这类成员根本不在结果里。

修复：`src/services/symboledit.ts` 不再依赖 provider 的范围，改为自行扫描 ——
`scan-braces`（从声明行起做花括号配平，跳过字符串/注释/模板串）、`scan-statement`（`declare function` 这类无体声明）、
`provider`（拿到 DocumentSymbol 时优先用它的 range）；成员名 `Class.member` 走两级查找（先定位容器，再在容器内找成员）。

### 根因 6：`vscode.git` 只发现 depth-1 仓库，深层仓库全部落到错误的 repo

`git.repositoryScanMaxDepth` 默认 1，所以 `<root>/projects/vsab`（depth 2）不会出现在 `vscode.git` 的
`repositories` 里。实测 `get_blame` 报 "不在仓库 xaga-root-research 里"（它拿到了唯一可见的那个仓库）。

修复：`src/services/git.ts` 改为 **git CLI 驱动** —— `repoRootOf(dir)` 先跑
`git -C <dir> rev-parse --show-toplevel`，失败才回退到扩展；`list_conflicts` 自己遍历工作区目录（深度 ≤2）
找 `.git`，逐仓库跑 `git diff --name-only --diff-filter=U`。

## 四、部署链（改代码后必须走完，缺一步就是"改了没生效"）

1. `cd projects\vsab`
2. `npm run typecheck` && `npm run build`（esbuild 会把工具目录 inline 进 CLI：看到 `[vsab] inlined 40 tools` 才算对）
3. `npm test`（smoke 40 条断言，`ALL CHECKS PASSED`）+ `npm run test:cli`（11 条，`CLI CHECKS PASSED`）
4. `Copy-Item dist\cli.js work\dsh-vsab-bridge\lib\cli.cjs -Force`（bundle 没有 sync 脚本，**必须手工同步**）
5. `npx @vscode/vsce package --no-dependencies --allow-missing-repository`
6. `code.cmd --install-extension vscode-agent-bridge-0.5.0.vsix --force`
7. 关掉所有 `Code.exe`，再 `node dist\cli.js doctor --workspace <文件夹>` 冷启动（21–40s）
8. `plugin_manager set_bundle`（`dsh-vsab-bridge`，先 `enabled:false` 再 `true`）让 DSH 重新 listTools
9. 实调一个新工具确认注册表刷新（例：`mcp__vscode__list_directory`）

## 五、验证证据（命令 + 输出要点）

1. 冷启动：`node dist\cli.js doctor --workspace ...` → `[vsab] 通道已就绪（21.3s / 26.3s 两次实测）` /
   `server {"name":"vscode-agent-bridge","version":"0.5.0"}` / `tools: 40 available`（sense 21 + edit 15 + run 4；collaborate 组未开启）/ `exit=0`
2. `mcp__vscode__list_directory{dir:"projects/vsab/src",depth:1}` → 5 个子目录 + `cli.ts(24421)` + `extension.ts(15574)`，`truncated:false`
3. `mcp__vscode__find_files{pattern:"**/*.md",dir:"projects/vsab"}` → 5 个真实文档（DESIGN/CONTRIBUTING/CHANGELOG/README/docs/STATUS），`excludedHeavy:true`
4. `mcp__vscode__search_files{query:"resolveFileUri",include:"projects/vsab/src/**/*.ts",maxResults:6}` →
   6 条 `文件:行:列` + 预览，`filesScanned:31`，`truncated:true` 附收窄提示
5. `mcp__vscode__get_file_info{file:"projects/vsab/src/services/fsview.ts"}` → 11109 字节 / 347 行 / typescript / `dirty:false`
6. `mcp__vscode__read_files{files:[{file:"src/core/registry.ts",startLine:1,endLine:12}],maxTotalChars:3000}` → 正确片段 + 第二项 `truncated:true`
7. MCP server 进程：`node.exe ... lib\cli.cjs mcp --workspace <文件夹>`（pid 随 reconnect 变化）；手动 JSON-RPC `initialize` → `serverInfo vscode-agent-bridge 0.1.9`、`tools:16→24`
8. 编辑三件套实测：`create_file{file:"work/tmp/vsab-e2e.txt"}` → `created:true, bytes:46, lines:3, opened:true`；
   `rename_file` → 成功（`importsUpdated:false` + 明说未改 import）；`code_actions{kind:"source.organizeImports",apply:true}`
   → `applied:"editor.action.organizeImports"`，随后 `read_file_range` 报 `dirty:true, diskChanged:false` 且未使用 import 行已被删
9. `code_actions` 的 provider 路线：`{file:"src/tmp-ca-probe.ts",line:1}`（不给 kind）→ 4 条动作，含 quickfix「从 node:path 删除导入」`isPreferred:true`
10. 0.4.0 `get_symbol_documentation{symbol:"gitStatus"}` → `hover` 两条（签名 + JSDoc 正文），
    `definitions` 指到 `src/services/git.ts:342`；`line:"342"` 单独给行号也得同一结果（默认列自动跳过 `export/async/function`）
11. 0.4.0 `get_changed_files` → 扫到 `13R_tmproot/redmi_13r_tmproot`（`deleted` 1 + `untracked` 1）与
    `projects/vsab`（6 个 `modified`）；不给 `repo` 时按深度 ≤2 自己找仓库，工作区根不是仓库也能用
12. 0.5.0 `get_call_hierarchy{symbol:"gitStatus",direction:"incoming"}` → `total:1`（sense.ts）；
    `direction:"outgoing"` → `total:7`（git/readStatus/resolveFileUri…），`root` 报 `git.ts:342` 列 23
13. 0.5.0 `get_signature_help{file:"git.ts",line:350,character:44}` → `readStatus(root: string, limit: number): Promise<StatusResult>`，
    `parameters` 两条，`activeParameter: 1`（光标在第二个参数）
14. 0.5.0 `get_document_links{file:"README.md"}` → 7 条，`target` 是 `https://img.shields.io/...` 全 URL
    （未修前是 `\badge\x.svg`：markdown provider 回的是 root-relative Uri，被当成绝对路径）
15. 0.5.0 `git_stage{repo:"work/tmp/gitstage-test",paths:["a.txt"]}` → `counts {staged:1}`、entry `M `；
    `unstage:true` → `counts {modified:1}`、entry ` M`。临时仓库用完即删，settings 里 `approvalMode` 的改动已还原
16. 0.5.1 `node scripts/e2e-check.mjs` → **26/26 通过**（`E2E CHECKS PASSED`）：26 个只读用例逐个真调
    `dist/cli.js call`，走 CLI → 管道 → 扩展同一条链路；缩进最高的是 `search_symbols` 13.5s 首查（TS 索引首建）
    与 `list_conflicts` / `get_git_diff` 2–4s（要扫 5 个嵌套仓库）
17. 0.5.1 `get_git_diff{}` → `{repos:[{repo:"projects/vsab", scope:".", lines:{added:…}}]}`：修前直接报
    「c:\Users\SGY666\Desktop\Note11Tpro 不在任何 git 仓库里」—— 工作区根不是仓库时它连试都不试
18. 0.5.1 `execute_command{command:'node -e "console.log(2)"}` → `{terminal,output,timedOut,executedIn:"terminal"}`：
    修前抛 `Cannot read properties of undefined (reading 'then')`（`TerminalShellExecution.exitCode` 在部分构建上是 undefined）

19. 0.5.2 `npm run e2e:write` → **13/13 通过**（`沙箱已清理`）：沙箱 `work/tmp/e2e-write-sandbox` 里建一次性 git 仓库，
    `create_file(overwrite)` / `create_file(拒绝覆盖)` / `apply_edit` / `apply_edit(oldText 未命中)` /
    `copy_file` / `rename_file` / `insert_before_symbol` / `insert_after_symbol` / `replace_symbol_body` /
    `git_stage` / `git_stage(unstage)` / `get_changed_files` / `revert_file` 逐条断言磁盘内容，全程 12.7s
20. 0.5.2 请求级审批：`--approval-mode never` 让 13 条写用例全过，而 `vsab.security.approvalMode` 始终没动
    （不必改用户设置，也就不必还原）；`never` 仍受 `workspaceOnly` 与只读校验约束
21. 0.5.2 符号冷启动：同一文件第一次 `insert_before_symbol` 报「没有符号信息」，加 400ms×2 重试后一次通过；
    复现方式：全新沙箱里对该文件第一次调符号工具
22. 0.5.2 `npm run e2e` 曾 2 条假失败（`get_references` / `get_blame` 报 `projects/vsab/projects/vsab/...`）——
    根因是脚本默认工作区取了 `process.cwd()`（= 包目录 `projects/vsab`），`SYM` 前缀被拼两遍；
    默认值改成仓库上两级后 26/26

23. 0.5.3 `mcp --approval-mode never` 实测对照：同一份 `destructive-only` 配置下，`mcp` 不带该参数调 `apply_edit`
    → **60150ms** 后 `tool apply_edit was denied by the user`；带 `never` → **167ms** `applied: true` 且文件已改。
    顺带修正一处遗留污染：测试期间曾把 `vsab.security.approvalMode` 写成 `never`，已从用户设置删除（恢复默认）

## 六、待办（对标上游，按收益排序）

- 已实现 P0 `run_and_check`（0.2.0）：跑命令前后比对诊断，回报 `introduced`/`fixed`/`settledMs`/`autoSettled`；`surface` 可选 `host`|`terminal`。0.3.0 另有 `get_git_diff`/`get_blame`/`list_conflicts` 补齐 git 侧自验。
- 已实现 0.4.0：`get_symbol_documentation`（hover 文档 + 定义/类型定义定位）、`get_changed_files`（跨嵌套仓库改动清单）
- 已实现 0.5.0：`get_call_hierarchy`（跨文件调用关系）、`get_signature_help`（参数提示）、`get_document_links`（文件内链接）、`git_stage`（暂存/取消暂存，走审批）
- 已实现 0.5.2：写类工具的端到端沙箱回归（`npm run e2e:write`，13 步）、请求级 `approvalMode`（`--approval-mode`）、符号工具冷启动重试
- P1 `check_file_exists`（已由 `get_file_info.exists` 覆盖，可不单独加）
- P2 终端日志尾部（`get_terminal_output` 已有，补 `tailLines`）
- P2 多根工作区下的 `dir/folder` 选择（现按活动文件夹推断）

## 七、环境陷阱（踩过的，别再踩）

- 这台机器的 pwsh `Get-Content` 默认按 GBK 解码 UTF-8 文件，直接读会看到 `鏅鸿兘浣撴ˉ` 之类乱码；
  **不要据此判断"文档坏了"**，用 `-Encoding utf8` 或 read 工具复核。
- `code.cmd --install-extension` 的 stderr 里有 Node `DEP0169` 弃用告警，属于正常噪音，退出码 0 才算成功。
- `@vscode/vsce` 首次运行会下载依赖，超时给足 180s；`--allow-missing-repository` 可跳过仓库校验。
- `code_actions` 的 `source.organizeImports` / `source.fixAll` 在本机 TS 语言服务下**不走 code action provider**
  （单行 range 与全文 range 实测都返回空）；必须执行编辑器命令 `editor.action.organizeImports` / `editor.action.fixAll`。
  工具已自动回退，但直接用 provider 会误判成"没有可用动作"。
- `--new-window` 在已有残留 Code.exe 进程时会被静默转发给旧实例，新窗口根本不开或开了不带文件夹；
  冷启动实验前必须先 `Get-Process Code | Stop-Process -Force`。

## 八、0.5.4 —— 两个「找不到符号」的入口

0.5.3 有 40 个工具，但「按名字找符号在哪个文件」只能靠 `search_symbols`（文本搜索）硬凑，
而 README 把它写成「类比 Ctrl+T」，容易让人以为它查的是符号索引。这一版补上真正的入口，并修掉 `rename_symbol` 的定位错位。

| 改动 | 结论 |
|---|---|
| 新增 `workspace_symbols` | 真正的符号索引检索（`vscode.executeWorkspaceSymbolProvider`）。**冷窗口首次调用返回空**：语言服务按需初始化、索引未建。工具会自己打开一个 `src/**` 源文件，等 700ms × 3 次重试，实测冷窗口首调即返回结果 |
| `rename_symbol` 支持符号名 | 新增 `symbol` / `occurrence`，工具自己定位声明处的标识符，不必调用方算列 |
| 修 `SymbolSpan.startLine` 基准混用 | span 里是 **1 起**的行号，原实现又 `+1` 再拿去 `lineAt()`（要 0 起），位置永远落在空行上 —— 语言服务于是报「无法重命名此元素」。直给 `line=1 character=17` 能成功，证明 provider 没问题，是定位算错 |
| 修 README 误导 | `search_symbols` 是文本匹配；真正的 `Ctrl+T` 现在是 `workspace_symbols` |

实测（`server 0.5.4 / 41 tools`，`npm test` ALL CHECKS PASSED，`test:offline` PASSED）：

| 场景 | 结果 |
|---|---|
| `rename_symbol {file, symbol:"oldName", newName:"renamedFn2"}` | `applied:true`，同文件两处引用一起改掉 |
| `workspace_symbols {query:"gitStatus"}`（冷窗口） | `src/services/git.ts:366 Function gitStatus()` —— 自愈生效 |
| `workspace_symbols`（工作区无 tsconfig，如 Note11Tpro 根） | 返回 `[]`，属预期：没有语言服务项目就没有索引 |

## 九、回归网补齐（0.5.4 同期）

`scripts/e2e-write-check.mjs` 从 13 步扩到 **15 步**，把 0.5.4 的两个新入口也纳入真实链路回归：

| 新增断言 | 覆盖什么 |
|---|---|
| `rename_symbol`（按符号名） | LSP 重命名链路 + `startLine` 1 起/0 起混用修复；断言**声明真的改名**，不是只换了引用 |
| `workspace_symbols` | 冷窗口自愈：沙箱里补 `tsconfig.json`，断言工具自己打开 `src` 源文件重试后能返回结果 |

实测 `node scripts/e2e-write-check.mjs` → **15 passed / 0 failed**。三层回归现在是：
`npm test`（25 条编译期断言）→ `test:offline`（31 组名）→ `e2e-check`（26 项只读）→ `e2e-write-check`（15 项写入）。

网络侧记一条：本机 `github.com` 主站在 2026-12-10 13:20 后被阻断（curl 超时），而 `api.github.com` 正常；
`git push` 走主站因此失败，暂时只能等恢复或走 `gh api` 的 Git Data 接口。

## 十、0.5.5 —— 调试能力从「默认关闭」搬到默认开启

| 改动 | 结论 |
|---|---|
| 四个 debug 工具 `group: "collaborate"` → `"run"` | collaborate 默认关闭，把「下断点看运行时」放那里等于没做；run 组本来就默认开 |
| 默认工具数 41 → 45，全开 50 | sense 21 / edit 15 / run 8 / collaborate 5 |
| 离线目录断言同步 | 默认 45；`--groups sense,collaborate` 27；collaborate 仍隐藏 `execute_vscode_command` |

这一版没有改任何工具实现，只改了归属 —— 但效果是「默认能力集」多出四件调试工具。

## 十一、0.5.6 —— 调试从「能启动」到「能看进去」

| 工具 | 机制 | 实测 |
|---|---|---|
| `debug_threads` | `DebugSession.customRequest("threads")` | `[{id:0, name:"dbg-stop.mjs [27568]"}]` |
| `debug_stack` | `customRequest("stackTrace", {threadId, levels})` | 首帧 `add @ dbg-stop.mjs:2:15`，次帧 `<anonymous> @ :5:15` |
| `debug_evaluate` | `customRequest("evaluate", {expression, frameId, context})` | `a + b` → `result:"42" type:"number"` |

要点：`frameId` 必须来自 `debug_stack` 的第一帧（DAP 的栈帧 id 由调试器分配，不能自己编号）；
没有活动会话时三个工具都直接报「先 debug_start 让程序停在断点上」而不是返回空数组 —— 空数组会被误读成"没有变量"。
默认工具数 45 → 48。

## 十二、0.5.7 —— 补全「看变量」

| 工具 | 机制 | 实测 |
|---|---|---|
| `debug_scopes` | `customRequest("scopes", {frameId})` | `[{name:"本地: inspect", variablesReference:1}, {name:"全局", variablesReference:2, expensive:true}]` |
| `debug_variables` | `customRequest("variables", {variablesReference})` | ref=1 → `user={name:'alice',age:30,tags:Array(2)}`；ref=3 → `age:30 / name:'alice' / tags:(2)['a','b'] / [[Prototype]]` |

要点：`scopes` 的顺序不稳定（本地在前是常见但非契约），agent 应按 `name` 找作用域而不是按下标；
`variablesReference=0` 表示标量、无子项，直接返回空数组而不是发请求（否则调试器报错）。
默认工具数 48 → 50。

## 十七、0.7.0（工具使用统计）

| 项 | 变化 |
| --- | --- |
| 计数位置 | `src/transport/rpc.ts` 的 `tools/call` 分支，**分发前**调用 `recordToolCall(name)`（失败也计入） |
| 存储 | `src/core/usage.ts` 内存计数，扩展激活时清零；`reset` 参数可手动清零 |
| 暴露 | 新工具 `get_usage_stats`（sense 组）→ `{ since, total, byTool[] }` |
| 测试 | `offlineTools.length === 54`、`--groups sense` 28 条断言已同步 |
| 工具数 | **54**（默认组 49 + collaborate 5） |

**为什么值得单独一个版本**：此前「agent 有没有积极用 vsab」只能靠翻日志或看人脸色——现在一个调用就能回答。这就是「二次即检查」：同一个疑问出现两次以上，就把它变成可执行、可测量的检查。

## 十六、0.6.1（git 状态带分支名）

`get_changed_files` 的每个仓库结果新增 `branch`（`git branch --show-current`）：agent 看改动时直接知道在哪个分支，少跑一次 `git branch`。分离 HEAD 或读取失败时缺省，不报错。

**实测**（本次改动就是用它自己改的）：`workspace_symbols` 定位 `StatusResult`（git.ts:309）→ `read_file_range` 读 → `apply_edit` 按行号改 interface → `replace_symbol_body` 改 `readStatus`（336-360 → 336-367，`scan-braces`）→ `get_diagnostics` 零诊断 → `npm test` 全过 → 装 0.6.1 后返回 `"branch": "main"`。

工具数 **53**（默认组 48 + collaborate 5）。

## 十五、0.6.0（审批模型：让 agent 真的能用写入）

| 变更 | 前 | 后 |
| --- | --- | --- |
| 编辑类写工具 | `dangerous` → 弹窗 → 60s 超时 → 拒绝 | 直接执行（WorkspaceEdit 可撤销） |
| 命令/索引/求值类 | 弹窗 | 弹窗（不变） |
| 审批超时 | 只写日志，返回 "denied by the user" | 弹警告 + 文案区分「拒绝」与「超时」 |

**这次是实测驱动**：`replace_symbol_body` 在 0.5.9 上返回 `denied by the user`，排查发现用户根本没点 —— 是超时。降级后同一调用直接成功（323-331 → 323-332，`scan-braces` 解析），`get_diagnostics` 干净。

## 十四、0.5.9（调试推进 + 求值自愈）

| 能力 | 做法 | 实测 |
| --- | --- | --- |
| 继续执行 | `debug_continue`（DAP `continue`） | `i` 0 → continue → **1** → continue → **2** |
| 暂停 | `debug_pause`（DAP `pause`） | 与 continue 共用 `firstThreadId` |
| 只给文件启动 | `debug_start {file}` = `type=node + program` | `started:true, session:"agent-bridge: node"` |
| 求值自愈 | `debug_evaluate` 缺 `frameId` 时自动取第一个帧 | 修前 `i` 报 ReferenceError，修后 **0** |

**真缺陷**：`debugEvaluate` 原来直传 `frameId: opts.frameId`，不传时 DAP 在**全局**求值 —— `1+1` 能算但 `i`/`total` 全 ReferenceError。补 `firstFrameId(session, threadId?)` 后自愈并回传 `frameId`（实测出现过 `frameId: 0`，说明 DAP 帧号可从 0 起）。

工具数 **53**（默认组 48 + collaborate 5）。

## 十三、0.5.8 —— 条件断点、logpoint 与清断点

| 能力 | 机制 | 实测 |
|---|---|---|
| 条件断点 | `new vscode.SourceBreakpoint(location, enabled, condition, hitCondition, logMessage)` | `condition:"i === 3"` → 停在 i=3（evaluate 回 `3`） |
| logpoint | 同上，第六参数 `logMessage` | `logMessage:"i={i}"` → `debug_state.active === false`（不暂停） |
| 清断点 | `vscode.debug.removeBreakpoints(...)`，按 `SourceBreakpoint.location.uri` 匹配 | 6 → `removed:6` → 0 |

要点：`addBreakpoints` 累积不覆盖，所以「清」是必需能力而不是便利功能；同一行同时挂条件断点和 logpoint 时，
条件断点先命中（暂不暂停与否取决于调试器对两者的优先级，实测 logpoint 在前、条件断点在后时会暂停）。
默认工具数 50 → 51。
