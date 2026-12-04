# 参与开发

## 本地跑通

```bash
npm ci
npm run typecheck        # tsc --noEmit，必须零输出
npm test                 # 构建 + 18 项协议断言（VS Code API 用替身）
npm run test:cli         # 4 项 CLI 帧转换断言（Windows：真实命名管道）
```

改完代码要装进真编辑器验证：

```bash
npm run package
code --install-extension vscode-agent-bridge-0.1.1.vsix --force
```

然后命令面板执行 **Agent Bridge: 打开控制面板** 看状态，或：

```bash
node dist/cli.js doctor --workspace .
```

重载窗口后扩展宿主冷启动需 30–60 秒，期间 `doctor` 报 `connect ENOENT` 属正常。

## 代码约定

- **零运行时依赖**。新增 `dependencies` 需要在 PR 里说明为什么不能用 Node 内置能力。
- 不用 `@modelcontextprotocol/sdk`，协议层在 `src/protocol/`，工具契约在 `src/core/registry.ts`。
- 任何返回给客户端的 payload 都必须 JSON 可序列化，且不带 VS Code 对象（`Uri` / `Position` 一律降级成字符串与数字）。
- 跨扩展宿主边界不要用 `instanceof` 判别 VS Code 类型，按字段形状判别（见 `src/services/symbols.ts`）。
- 写文件的工具必须以磁盘为准：`doc.save()` 失败就回退 `workspace.fs.writeFile`，并把 `saveErrors` 返回给调用方。

## 提交

- 提交信息用中文或英文都行，格式 `<范围>: <做了什么>`，例如 `terminal: 无 shell integration 时回退宿主执行`。
- 行为变化要同步 `CHANGELOG.md`。
- 涉及安全模型（审批、边界、白名单、审计）的改动请在 PR 描述里写清威胁模型。
