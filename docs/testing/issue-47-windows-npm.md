# #47 Windows npm 全局安装的 Agent 发现

目标版本 v0.4.2，基线 `457791222f049fa28ca448ec3a9686da03c15d58`。2026-12-19 在 macOS 26.0.1、Node 22.20.0、pnpm 11.25.0 验证。

[反馈](https://github.com/someblue/weibo-im/issues/47) 来自 Windows 10 19045。协调者提供的 Windows 11 26300 x64 复现记录显示，v0.4.0 和 v0.4.1 仅有临时 PATH 顶层的两个 npm 命令时，分别刷新两次均为空，加入同名 exe 后均可初始化。

## 本地回归

- 在基线上先运行新增发现测试，3 项中 2 项失败，合法的 npm 入口没有被发现。修复后运行 `pnpm exec vitest run tests/acp`，5 个文件共 63 项通过。
- 在含空格的临时目录模拟 Windows，确认独立 ACP 优先，其次为原有原生 CLI，最后才从 PATH 中匹配两个指定 npm 目标。缺文件、空入口、其他包、命令尾部附加操作和缺适配器均跳过。配置合并逻辑未改。Linux 忽略这些 cmd，已有 macOS 发现测试通过。
- 测试在临时目录构建随包适配器并向两者发送 ACP initialize，均返回版本。Claude 使用占位文件，此握手不证明原生程序可运行。Codex 使用无执行权限的合成 JS，收到 initialize 并记录 Node、脚本绝对路径和 app-server 参数。构建依赖 codex-acp 2.13.0 的 Node 入口定位语句，升级后若匹配次数不为 1，构建会失败，需复核该处。
- `pnpm exec tsc --noEmit --incremental false` 和 `pnpm exec eslint scripts/build-acp-bridges.mjs src/server/acp/local-agents.ts tests/acp/windows-npm.test.ts` 通过。

## Windows 隔离复验（待执行）

1. 在干净基线检查并应用补丁，按锁文件安装，运行 `pnpm exec vitest run tests/acp/windows-npm.test.ts`。重新构建服务和随包适配器，确认使用新生成的 codex.mjs。
2. 仅在隔离进程 PATH 放入含空格的临时 npm 目录，排除其他同名程序及显式配置。沿用可信合成 CLI，令 claude.cmd 直接指向 `node_modules/@anthropic-ai/claude-code/bin/claude.exe`，codex.cmd 通过 npm 的 "%_prog%" 指向 `node_modules/@openai/codex/bin/codex.js`。顶层不放 exe。JS 可复用新增测试中的 JSON 行应答逻辑。
3. 用原隔离环境连续两次请求 `GET /api/agent/agents?refresh=1`，检查 claude 和 codex 均为 detected、available 且有版本。核对 Codex 子进程使用随包 node.exe，脚本路径为单个参数。移走入口后再刷新，对应项应消失。恢复顶层 exe 后检查原路径优先。
4. 未在本机运行 Windows 桌面、真实账号、真实厂商 CLI 或对话。仅支持上述两个 npm 布局，不解释任意 cmd 或 PowerShell。非空文件的实际可运行性仍需在启动时验证。
