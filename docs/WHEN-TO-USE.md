# 什么时候用 vsab，什么时候用 shell

一句话：**改代码走 vsab，跑命令走 shell**。

vsab 的编辑工具走 LSP / `WorkspaceEdit`，是原子的、可撤销的、会自动补 import；shell 的 `sed`/`>` 做不到这些，
而且会绕开编辑器的缓冲状态。反过来，shell 擅长的是「启动进程、跑测试、git 批量操作」，这些不需要编辑器参与。

## 对照表

| 任务 | 用 vsab | 用 shell / 内置工具 | 为什么 |
|---|---|---|---|
| 改一个函数体 | `replace_symbol_body` | ✗ | 按符号范围改。行号编辑一旦文件变动就会连下一个函数一起删掉 |
| 在符号前后插入 | `insert_before_symbol` / `insert_after_symbol` | ✗ | 同上，不需要先数行号 |
| 改一行 | `apply_edit`（带 `oldText`） | `edit` | 两者都行；`apply_edit` 多了 diff 审阅与冲突检测 |
| 重命名符号 | `rename_symbol`（LSP，给 `symbol` 即可） | ✗ | 连 import 一起改，这是 LSP 的活，正则替不了 |
| 找某个符号在哪个文件 | `workspace_symbols` | `grep -rn` | 走语言服务的符号索引，只回声明处；文本搜索会把调用点、注释、字符串一起捞出来 |
| 全文/正则批量替换 | ✗ | `ultra_replace` / `ultra_regex` | 批量替换与符号语义无关，走 shell 更快 |
| 看当前错误 | `get_diagnostics` | `tsc --noEmit` | 语言服务已经算好了，省一次构建 |
| 改完验证有没有弄坏 | `run_and_check` | ✗ | 它把命令前后的诊断做差分（`introduced` / `fixed`） |
| git 状态 | `get_changed_files` | `git status` | vsab 跨嵌套仓库（`vscode.git` 只看工作区根那一层） |
| 看某行的历史 | `get_blame`（可带 `symbol`） | `git blame` | 符号形态不需要先查行号 |
| 跑测试 / 构建 | `execute_command` 或 `run_and_check` | `bash` | 要人看得见、要继承编辑器环境；纯批处理用 `bash` 更快 |
| 读文件片段 | `read_file_range` / `read_files` | `read` | vsab 能读到**未保存的缓冲**；磁盘内容用 `read` |
| 找文件 / 搜内容 | `find_files` / `search_files` | `glob` / `grep` | 都行。大仓库 `glob`/`grep` 更快，要「尊重 exclude / 重目录」用 `find_files` |

## 三个反常识（都是实测踩出来的）

1. **诊断只对「被编辑器打开的文件」或「被 tsconfig 覆盖的文件」存在。**
   `get_diagnostics` 对一个从没打开、也不在任何项目里的文件恒回空 —— 那不是它坏了，
   是 TS 语言服务根本没有分析那个文件。`run_and_check` 会先 `showTextDocument` 再等，就是为了绕这个。
2. **`executeLinkProvider` 在 TypeScript 文件上返回 0 条**（TS 语言服务不注册 link provider），
   Markdown 才有；而且 Markdown 的相对链接以 root-relative Uri 返回，Windows 上会被当成绝对路径。
3. **`edit` 组的危险工具默认要审批**（`approvalMode: destructive-only`）。
   在无人的窗口里批量跑 `apply_edit` / `replace_symbol_body` 会卡满 60 秒再被判拒绝（实测 60150ms → `denied by the user`）。
   0.5.2 起可以**按请求**给 `approvalMode`（`call --approval-mode never`）；0.5.3 起
   `mcp --approval-mode never` 也会把它附在每个转发帧上（实测 167ms 成功），不必改用户设置，`workspaceOnly` 照旧生效。

## 不要做的事

- 不要用 `bash` 里的 `>` 或 `sed -i` 改源码，然后指望编辑器知道 —— 编辑器不会自动重载，下次 `read_file_range` 读到的是旧缓冲。
- 不要用「行号编辑」（`rename_file` 之外的按行删改）—— 文件一变动行号就漂，符号级工具没有这个问题。
- 不要把 `git` 操作全交给 `vscode.git` 扩展 —— 它只发现工作区根那一层仓库，嵌套布局会漏。

## 维护者自检（改完代码／发版前）

```bash
npm run typecheck                        # 类型
npm run build && npm test                # 单元 + 工具表（40 条离线断言）
npm run e2e                              # 只读端到端 26 条，走 CLI → 管道 → 扩展
npm run e2e:write                        # 写类端到端 13 条，沙箱里建一次性 git 仓库
node dist/cli.js doctor --workspace <工作区>   # server 版本 / 工具数 / 通道
```

`e2e:write` 需要 `--approval-mode never`（脚本自带），否则在无人窗口会等审批；
它建在 `work/tmp/e2e-write-sandbox`，用例结束自动删，不碰真实仓库。
