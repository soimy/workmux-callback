# 多引擎交接

先读 [开发计划](multi-agent-plan.md) 和 [架构](architecture.md)。每轮先通过独立子代理审核，再同步这两份多引擎文档，执行验证、提交、推送并核对远端。不要自动合并或部署。

## #4 首轮记录

- PR #4 位于 `feat/multi-agent`，原始实现 `d54251f` 已整合主干 `577b1bf`。2026-12-30 独立子代理审核通过，`node --test` 83 项通过。两种 Worker 均补测篡改回执时拒绝复核与验收，自动和手动回收均保留一次性进程的窗格（`headless-runner`），避免关闭被复用的窗格。
- 接下来从 #4 开 `feat/development-workers`，PR-A 先以 #4 为基线，在绑定 Codex 明确授权下限制编辑和执行本地测试。关注测试退出状态、被测内容与实际提交的一致性，保留失败现场。#4 合并后重新核对基线。
- 原始 #4 有 70 项离线测试，隔离 Rex 与合成进程已覆盖接收、待复核、确认、焦点及去重。真实 DSH 验证过配置与错误会话拒绝，真实 agy 验证过认证失败。尚无登录模型、活动 TUI 并发或真实通知验收。
- 交互 dst 使用 dsh-tui 的 OSC 7501。后台 dst 直接走 DSH headless，因 dst 0.22.2 的自动化命令不接受 DSH 0.4.0-rc.2。agy 使用 stream-json。保持固定参数数组和标准输入，严禁执行模型返回的命令或从 `completed` 推断 shell 成功。

## 复核入口

- `bin/workmux-callback.mjs` 解析和限定参数。`src/workers.mjs` 负责任务、复核和交付，`src/worker-state.mjs` 保存本地状态，`src/worker-watch.mjs` 对账并通知。
- `src/headless-worker.mjs` 校验独立 Rex 进程，`src/headless.mjs` 读取引擎事件，`src/worker-receipt.mjs` 复核证据。重点检查绑定、轮次、目录、窗格、进程及报告是否一致。
- 使用 `git worktree list`、`git status -sb`、`git log -1 --oneline` 核对当前分支。测试只指向临时 HOME 与临时 Git 仓库，Rex 使用独立服务及明确会话与窗格。不要读取真实票据或改动全局 hooks。

## 最新主干兼容

2026-12-30，#4 已继续整合主干 `71f9223`，上面的 `577b1bf` 是前一轮记录。PR-A 已在 [#7](https://github.com/soimy/workmux-callback/pull/7) 单独开发。独立子代理审核通过，`node --test` 89 项全部通过。新回归覆盖 dst 进程归属变化、9999 毫秒不提醒和 10000 毫秒复核后提醒，保持不抓取窗格内容、不发键。若再合并监听器改动，保留 `snapshotAt`、`refreshDue`、引擎及目录身份复核和 Codex 专属读屏条件。
