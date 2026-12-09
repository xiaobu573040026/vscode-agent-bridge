# 与开源同类项目的全面对比（2026-12-09）

对比对象与数据来源（都是直接读仓库原文，不是二手总结）：

| 项目 | 形态 | 工具数 | 来源 |
| --- | --- | --- | --- |
| [juehang/vscode-mcp-server](https://github.com/juehang/vscode-mcp-server) | VS Code 扩展 + streamable HTTP | 12 | `work/tmp/upstream/juehang-readme.md` |
| [oraios/serena](https://github.com/oraios/serena) | Python 进程 + 各语言 LSP | ~39（+12 JetBrains 专用） | 仓库 `src/serena/tools/*.py` 类名 |
| [Romixof/vscode-mcp-server](https://github.com/Romixof/vscode-mcp-server) | VS Code 扩展 + HTTP，88 工具全家桶 | 88 | `work/tmp/upstream/romixof-readme.md` |
| **vsab（本仓库）** | VS Code 扩展 + 命名管道 + stdio CLI | 25 | `node dist/cli.js list` |

## 一、按能力域的覆盖对比

✓ 完整 / ◐ 部分 / ✗ 无

| 能力域 | juehang | serena | Romixof | **vsab** |
| --- | --- | --- | --- | --- |
| 读文件（区间/多文件/预算） | ✓ | ✓ | ✓ | ✓（含未保存缓冲） |
| 列目录 / glob | ✓ | ✓ | ✓ | ✓ |
| 全工作区文本搜索 | ✗ | ✓ | ✓ | ✓ |
| 符号搜索 / 大纲 | ✓ | ✓ | ✓ | ✓ |
| 定义 / 引用 / 实现 / 声明 | ◐ | ✓ | ✓ | ✓（`get_symbol_info` 一次拿全） |
| hover 文档 / 签名 | ◐ | ✓ | ✓ | ✓ |
| 诊断（文件级） | ✓ | ✓ | ✓ | ✓（+按码/文本过滤） |
| **诊断（符号级）** | ✗ | ✓ | ✗ | **✗ 本次补** |
| 按行替换 | ✓ | ✓ | ✓ | ✓ |
| **按符号改函数体 / 前后插入** | ✗ | ✓ | ✗ | **✗ 本次补** |
| 跨文件重命名（LSP） | ✗ | ✓ | ✓ | ✓ |
| 批量正则替换 | ✗ | ✓ | ✗ | ✗（bash 可替代） |
| 人工确认的 diff 预览 | ✗ | ✗ | ◐ | ✓ `propose_edit` |
| 陈旧写保护（revision） | ✗ | ✗ | ✗ | ✓ |
| 终端执行 | ✓ | ✓ | ✓ | ✓ |
| **命令 + 诊断差分** | ✗ | ✗ | ✗ | ✓ `run_and_check` |
| 后台任务 / 取输出 | ✗ | ✗ | ✓ | ◐（`execute_command` 同步） |
| 调试（断点/启动/状态） | ✗ | ✓（JetBrains） | ✗ | ◐ 有但默认关 |
| **git 只读（diff/blame/冲突）** | ✗ | ✗ | ✓ | **✗ 本次补** |
| git 写（commit/stash/branch） | ✗ | ✗ | ✓ | ✗（交给 bash） |
| 测试运行 / 覆盖率 | ✗ | ✗ | ✓ | ◐（`run_and_check` 可跑任意命令） |
| 调用图 / 影响面 | ✗ | ✗ | ✓ | ✗ |
| 记忆系统 | ✗ | ✓ | ✓ | ✗（DSH 侧有 mnemon，不需要） |
| 浏览器 / 数据库 / OCR / PDF | ✗ | ✗ | ✓ | ✗（DSH 侧另有工具） |
| **重启语言服务** | ✗ | ✓ | ✗ | **✗ 本次补** |

## 二、vsab 独有（四家都没有）

1. **`run_and_check` 的诊断差分**——不是"跑完给你一堆诊断"，而是"跑完告诉你**这次改动**引入了哪几条、修好了哪几条"。上游四家都要自己 diff 两次输出。
2. **按需拉起编辑器，无端口**：`juehang` 和 `Romixof` 都是 HTTP 常驻端口（juehang README 自己写了安全警告，且承认没做认证）；vsab 走命名管道 + stdio CLI，没有监听端口，DSH 侧不需要配置 URL。
3. **写入前的人工确认与会话超时**：`propose_edit` 走 VS Code diff 预览，`security.approvalTimeoutMs` 到期**拒绝并回原因**，而不是永远挂着。
4. **陈旧写保护**：`apply_edit` 带 `expectedRevision`，文件被别的工具改过就拒绝，不静默覆盖。
5. **诊断采样的可靠性工程**：揭示文件必须用 `vscode.open`（`openTextDocument` 不激活语言扩展，会让差分恒为空），并回 `scope.opened` 让调用方判断差分是否可信。

## 三、vsab 缺的，按对"辅助写代码"的收益分级

### P0（本次做）

| 缺口 | 谁有 | 为什么值 |
| --- | --- | --- |
| `replace_symbol_body` / `insert_after_symbol` / `insert_before_symbol` | serena | 智能体改函数体不该靠数行号。按符号拿范围→整体替换，闭合括号不会漏，改名不会越界 |
| `get_diagnostics_for_symbol` | serena | 改完函数立刻知道"是这个符号的问题"，而不是整个文件 30 条里翻 |
| `restart_language_server` | serena | 诊断卡死/不刷新时的唯一解（装完依赖、切换分支后常见） |
| `get_git_diff` / `get_blame` / `list_conflicts` | Romixof | 只读，风险低；编辑器视角的 diff 比 `git diff` 更准（能区分 staged/unstaged、未保存缓冲） |
| `copy_file` | juehang | 建新文件时保留权限/换行符，比 `write_file` 更省事 |

### P1（下轮候选）

- `call_graph`（Romixof）：VS Code 的 call hierarchy provider 覆盖不全（TS 可以，很多语言没有），做出来会有一半语言不可用，需要先说清边界。
- `find_dead_code` / `find_duplicate`：算法题，价值高但假阳性会把智能体带偏。
- `background_task` + `retrieve_output`：`execute_command` 已经在超时后转后台，缺的是"事后取输出"的句柄。
- `replace_in_files`（批量正则）：`bash` + `sed` 已经够，做了是重复。

### P2（不做，或由 DSH 侧其他工具覆盖）

记忆（mnemon）、浏览器（windows MCP）、数据库（`ultra_db`）、OCR/PDF（`ultra_doc`）、安全扫描（`ultra_*`）、测试覆盖率（工具链自有）、Skills 打包（DSH 自带）。

## 四、本次迭代（0.3.0）范围

25 → 33 个工具：

```
新增 sense：get_diagnostics_for_symbol、restart_language_server
新增 edit ：replace_symbol_body、insert_after_symbol、insert_before_symbol、copy_file
新增 git  ：get_git_diff、get_blame、list_conflicts
```

验收标准：每个新工具至少一次真实调用（真文件、真符号、真仓库），并把关键边界写进 `docs/AGENT-USAGE.md`；`npm run typecheck` / `npm test` / smoke 断言全绿。
