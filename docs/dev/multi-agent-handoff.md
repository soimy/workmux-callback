# 多引擎交接

先读 [开发计划](multi-agent-plan.md) 和 [架构](architecture.md)。每轮先通过独立子代理审核，再同步这两份多引擎文档，执行验证、提交、推送并核对远端。不要自动合并或部署。

## 当前接手点

[PR #4](https://github.com/soimy/workmux-callback/pull/4) 与 [PR-A #7](https://github.com/soimy/workmux-callback/pull/7) 已合入 `main`，对应 `781c594` 和 `09565a7`。本仓库已部署工作流用于开发与验收。接下来用本次配置 PR 验证真实 GitHub 回调，再验证已登录 agy 和 dst 的读文件、提案质量、失败退出、可见通知和并发，之后推进 PR-B。

### 本仓库工作流

- 从主 checkout 使用 Workmux。根目录 `.workmux.yaml` 指定 `main`、`.worktrees/`、Codex 主窗格和 25% 辅助窗格。本项目仅需 Node 标准库，不运行安装钩子或复制本地状态。受管 Worker 的目录、基线和权限仍由派发命令单独控制。
- 开发配置分支为 `feat/workmux-workflow`。在配置 PR 合并前，主目录保有相同的未跟踪部署副本。更新主目录前先比较本地文件、配置分支和远端版本。若远端已跟踪且三者一致，先把部署副本移至 `.local/` 的新备份名，再快进更新。若有差异，保留双方并人工核对。
- 2026-12-30 本机验收使用已安装的 `09565a7`。在仓库专用 Rex 会话中，`Workmux-Callbacks` 监听 Codex、agy 和 dst，`Workmux-GitHub` 运行 `github watch --deliver`。两者均在后台，主对话身份固定。不要仅凭标签名识别进程或重新绑定。停止时核对主目录、会话和目标后，在对应窗口按 Ctrl+C。重启前先查监听状态，沿用现有绑定和订阅。
- 维护者已在本机启用新 Worker 自动复核，关闭自动清理和代选。GitHub 过滤机器人和本人评论，保留本人新 PR。策略含 `review,post,triage,implement`，外部 PR 静默 60 分钟，并发 2，本人分支未启用 `fix`。对外评审只适用于他人的 PR，Issue 开发须逐案确认方案。这里记录的是验收时的配置，实际权限以本机有效策略为准。换绑、重设路由或恢复订阅后须重新核对授权。
- 先用 `workmux-callback doctor --session "$SID" --include agy,dst` 核对明确指定的会话，再查 `worker policy`、`github status` 和 `github tasks`。在主目录用已安装的 CLI 派发，在隔离工作树中运行 `node --test` 和 `git diff --check`。开发中的 CLI 先用临时 HOME 与独立 Rex 验证，不对日常会话注入测试。详见[接入指南](../setup.md)。
- 独立子代理审核通过。真实 Workmux 在临时仓库的非主分支上正确选用主干、创建工作树且未执行安装钩子。隔离 Rex 和代理替身验证了双窗格与原焦点。仓库专用 Rex 后台运行 99 项测试全部通过。真实 GitHub 首轮采集 8 次请求无错误，随后核对采集器与监听器的进程、工作目录和绑定。采集成功或 `queued` 均不能证明主对话已收到消息。

## #4 首轮记录

- PR #4 位于 `feat/multi-agent`，原始实现 `d54251f` 已整合主干 `577b1bf`。2026-12-30 独立子代理审核通过，`node --test` 83 项通过。两种 Worker 均补测篡改回执时拒绝复核与验收，自动和手动回收均保留一次性进程的窗格（`headless-runner`），避免关闭被复用的窗格。
- 原始 #4 有 70 项离线测试，隔离 Rex 与合成进程已覆盖接收、待复核、确认、焦点及去重。真实 DSH 验证过配置与错误会话拒绝，真实 agy 验证过认证失败。尚无登录模型、活动 TUI 并发或真实通知验收。
- 交互 dst 使用 dsh-tui 的 OSC 7501。后台 dst 直接走 DSH headless，因 dst 0.22.2 的自动化命令不接受 DSH 0.4.0-rc.2。agy 使用 stream-json。保持固定参数数组和标准输入，严禁执行模型返回的命令或从 `completed` 推断 shell 成功。

## PR-A 验收记录

- 已实现本地 Codex 协调员指定 agy、dst Worker 的单文件开发。两个路径必须是已跟踪的普通文本文件。模型只能提出一处原文替换。运行时使用专用工作树和明确指定的 Node 测试。操作示例和约束见[接入指南](../setup.md#多引擎接入与限制)。
- 初审指出慢速 Git 检查可能遮蔽用户保存或接管。已用回归测试复现并修正。目标替换前重新读原文，完成记录写入前复核绑定与接管。独立子代理复审通过。最后一次比较与文件替换是两次系统调用，人工修改前先 `worker keep` 并确认执行器已退出。取消或接管不会回滚已写入内容。
- 失败结果可能在派发返回之前到达。若命令退出 1 并返回 `blocked`，先检查返回的任务状态。晚到时会先返回 `running` 和退出码 0，随后进入 `blocked`。已修正测试中要求先返回运行中的假设，独立增量复审通过，失败用例连续复测三次通过。
- Node 26.13.1 下 `node --test` 93 项全部通过。常规测试在临时 HOME 和 Git 仓库运行，使用替身模拟 Rex、Workmux、引擎和队列。常规测试用真实 Node 执行合成测试，跳过嵌套的系统沙箱。另以 `NATIVE_SANDBOX=1 node --test --test-name-pattern='development binds|development refuses a failed|development rechecks' test/cli.test.mjs` 在支持沙箱的 macOS 终端验证 4 项，覆盖两引擎成功、失败退出和验收中接管。
- 隔离实测使用临时 HOME、临时 Git 主目录、独立 Rex 服务、真实 Workmux 和系统沙箱，模型和 Codex 队列为替身。两个引擎各一次 `running → pending-review → completed`。独立复跑合成测试、临时提交后核验通过。重复查询没有重复投递，共两条回调。原活动标签及主目录文件不变。测试监听器和服务已停止。
- 下一步先用获准的已登录模型核对真实文件读取、结构化替换质量、测试失败和回调可见性。尚未覆盖真人通知、活动 TUI 并发及真实模型的代码质量。完整协调员与多模型交叉审核按计划另开 PR。

## 复核入口

- `bin/workmux-callback.mjs` 解析和限定参数。`src/workers.mjs` 负责任务、复核和交付，`src/worker-state.mjs` 保存本地状态，`src/worker-watch.mjs` 对账并通知。
- `src/headless-worker.mjs` 校验独立 Rex 进程，`src/headless.mjs` 读取引擎事件，`src/worker-receipt.mjs` 复核证据。重点检查绑定、轮次、目录、窗格、进程及报告是否一致。
- `src/development.mjs` 负责路径、原文、沙箱测试和内容摘要。检查真实退出码与 `.runner` 记录、`.progress` 摘要及独立核验的提交是否一致。不要根据模型自报完成验收。受阻时先查 `worker status`、工作树和进程，勿重发同一任务或直接清理。
- 使用 `git worktree list`、`git status -sb`、`git log -1 --oneline` 核对当前分支。测试只指向临时 HOME 与临时 Git 仓库，Rex 使用独立服务及明确会话与窗格。不要读取真实票据或改动全局 hooks。

## 最新主干兼容

2026-12-30，#4 已继续整合主干 `71f9223`，上面的 `577b1bf` 是前一轮记录。PR-A 已在 [#7](https://github.com/soimy/workmux-callback/pull/7) 单独开发。独立子代理审核通过，`node --test` 89 项全部通过。新回归覆盖 dst 进程归属变化、9999 毫秒不提醒和 10000 毫秒复核后提醒，保持不抓取窗格内容、不发键。若再合并监听器改动，保留 `snapshotAt`、`refreshDue`、引擎及目录身份复核和 Codex 专属读屏条件。
