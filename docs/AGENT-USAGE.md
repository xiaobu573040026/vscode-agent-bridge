# 智能体用法：把 25 个工具用成一条闭环

这份文档不是工具清单（见 README 的「工具参考」），而是**智能体侧的判断规则**：什么时候该用哪个工具，哪些结果可以信，哪些是"看起来成功"。

## 一句话

窗口里已有一份"用户视角"的编辑器状态（诊断、符号、引用、终端、diff 预览）。这 25 个工具是把它交给智能体的唯一通道——不走这套，智能体只能读磁盘，读不到语言服务算出来的东西。

## 三个动作与推荐顺序

### 看：先问语言服务，再读文件

1. `get_diagnostics` —— 任何"改之前先看现状"的第一步。便宜、不需要开窗口。
2. `get_symbol_info`（`kinds: ["definition","hover","signature"]`）—— 定位到某个名字，比读整个文件省。
3. `workspace_outline` —— 只想知道文件结构时用它，不要 `read_files` 整个 3000 行。
4. `search_files` / `search_symbols` —— 找"在哪儿用到"，比 `grep` 多一层语言语义；只知道**符号名**、要问"它定义在哪个文件"用 `workspace_symbols`（真 `Ctrl+T`，冷窗口会自己唤醒语言服务再重试）。

只有需要原文的时候才 `read_files` / `read_file_range`。

### 改：能用 `edit` 就不用 `write`

- `edit` / `multi_edit`：精确替换，命中唯一才落盘，改坏了能看见 diff。
- `apply_edit`：直接写盘，没有预览。适合"已经想清楚、且改动小"。
- `propose_edit`：**人来点确认**才落盘。人不在电脑前时不要用，会一直挂着。
- `rename_symbol`：跨文件改导入，别手工替换；给 `symbol`（可含 `Class.member`）即可，工具自己定位声明，不用算行列。
- `format_document`：改完顺手格式化，省得 lint 抱怨。

### 验：`run_and_check` 是唯一能证明"没弄坏"的工具

```
run_and_check { command: "npm run typecheck", files: ["src/foo.ts"] }
→ { opened: 1, before: {total: 0}, introduced: [...], fixed: [], remaining: {...} }
```

- `introduced` 非空 = 你刚把代码弄坏了，看它给你哪一行。
- `opened: 0` = 这一次的差分**不可信**（文件没被揭示，语言服务没算诊断），要显式 `open_files` 再跑。
- `settledMs` 是实际等待时间；`note` 会告诉你"命令成功但没有新增诊断"还是"已自动多等到 Xms"。

### 查：断点看运行时（0.5.5+，默认开启）

静态分析能告诉你"这行调了什么"，只有调试器能告诉你"它当时拿到了什么值"。链路是固定的 10 步：

```
set_breakpoints → debug_start(noDebug:false) → debug_state → debug_threads
  → debug_stack → debug_scopes → debug_variables → debug_evaluate
  → step_over / step_in / step_out → debug_stop
```

三个必须记住的接缝（错一步后面全是空数组，而且不会报错）：

1. **`frameId` 只能来自 `debug_stack`**（`frames[i].id`）。自己按 0/1/2 编号在多数调试器上碰巧能用，但那是巧合不是契约。
2. **`scopes` 的返回顺序不是契约**，按 `name`（本地/全局）找作用域，别按下标。
3. **`variablesReference = 0` 表示标量、没有子项**，不要拿它去请求 `debug_variables`（调试器会报错）。

验证这条链路本身有没有坏：`npm run test:e2e:debug`（9 条断言，真起一个 node 调试会话，约 5 秒）。

## 三条硬边界（不理解就会得到假结果）

### 1. 诊断只为"编辑器里打开的文件"存在

语言扩展（TypeScript 等）是在**文件真的出现在编辑器里**时才激活的。`openTextDocument` 只把文档塞进内存，不激活语言。

- 表现：文件明明有错，`get_diagnostics` 返回 `No diagnostics.`，`introduced` 恒为空。
- 处理：先 `open_files`（等价用户点击打开），等 1~2 秒再取诊断。
- `run_and_check` 已经内置这一步（`vscode.open`），并回 `opened` 让你核对。

### 2. 改盘到诊断刷新有延迟

外部工具（智能体的 `edit`、脚本、`git checkout`）改完文件，VS Code 要等 file watcher 才 reload。

- 3 秒常常不够，8 秒一般够。
- `run_and_check` 先等 2.5s，再按**文件 mtime 变化**追等最多 5s——所以"命令没改任何文件"时它不会白等。

### 3. 危险动作会弹窗，没人点就一直挂着

`execute_command`、`apply_edit`、`write_file`、`run_and_check` 这些默认要确认。

- 窗口被最小化 / 没聚焦 / 人不在 → 弹窗没人点 → 工具调用挂住（不是失败，是"永远在等"）。
- `security.approvalTimeoutMs`（默认 60000，0 = 永不超时）到期会**拒绝并返回原因**，比静默挂着好。
- 批量改文件时优先用 `edit` / `multi_edit`（不弹窗），把 `apply_edit` 留给单次、需要人看的改动。

## 接入 DSH

`dsh profile` 的 patch 里加一行 bridge（详见 README「接入 DSH」）：

```yaml
- id: vsab-bridge
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: vscode
    transport: stdio
    command: 'C:\Program Files\nodejs\node.exe'
    args: ['<path-to>/lib/cli.cjs', 'mcp', '--workspace', '<项目目录>']
    toolCallTimeoutMs: 120000      # 冷启动要等编辑器
    startupTimeoutMs: 45000
    failOnStartupError: false      # VS Code 没开不该拖垮智能体
    reconnect:
      enabled: true
      initialDelayMs: 1000
      maxDelayMs: 15000
      maxAttempts: 0
```

挂上之后智能体看到的是 `mcp__vscode__*` 这一组。工具表在 DSH 会话开始时快照，**装完扩展或改过配置要重开会话**才能看见新工具。

## 冷启动

- 通道在扩展宿主启动后才存在，冷启动实测 **26–43 秒**（这台机器），`--spawn-timeout` 默认 90000。
- 残留的 `Code.exe` 会吞掉 `--new-window` 请求：`doctor` 发现"进程在跑但通道不出现"时先报这个，再考虑重启窗口。
- CLI 侧会自动重试拉起（`--retry-every`，默认 30000ms，最多 2 次）。

## 什么时候**不要**用这套

- 纯文本搜索、批量改名、跑构建 —— 直接 `bash` 更快，别绕一层编辑器。
- 需要读未保存缓冲以外的真实磁盘内容 —— 用 `bash cat`，别用 `read_file_range`（它读编辑器视角）。
- 人不在电脑前、又要跑危险命令 —— 先确认 `approvalMode` 是 `auto`，否则会等到超时。
