# 多引擎交接

先读 [开发计划](multi-agent-plan.md) 和 [架构](architecture.md)。每轮先通过独立子代理审核，再同步这两份多引擎文档，执行验证、提交、推送并核对远端。不要自动合并或部署。

## 当前接手点

[PR #4](https://github.com/soimy/workmux-callback/pull/4)、[PR-A #7](https://github.com/soimy/workmux-callback/pull/7) 和 [PR #8](https://github.com/soimy/workmux-callback/pull/8) 已合入 `main`，对应 `781c594`、`09565a7` 和 `deffea7`。R1 已在独立工作树启动。R1 交付后先做 R1.5 命名，同步推进 #9 方案核对。PR-B 暂缓，先完成[稳定化与实际验收](multi-agent-plan.md#修复顺序与验收)。

### R1 启动与交付

1. 核对主目录、分支、远端主干和工作树。按下方工作流检查当前绑定及监听器。保留失败的 agy、dst 工作树与原始回执，不向旧任务输入或覆盖原现场。
2. 基线 `deffea7`。在主目录用 `workmux-callback worker status r1-receipts` 核对原轮次。原生 Codex 已在独立 Rex 标签页接收任务，工作树为 `.worktrees/wm-r1-receipts`，分支为 `wm-r1-receipts`。不要重新派发或向正在运行的任务注入指令。
3. 先用合成数据写出双 SHA 拒绝及诊断丢失的失败用例。沿 `src/github-tasks.mjs`、`src/workers.mjs`、`src/worker-receipt.mjs` 核对派发身份、输入摘要与复验。沿 `src/headless.mjs`、`src/headless-worker.mjs`、`src/worker-watch.mjs` 追踪失败如何传至状态查询。按 R1 限定范围，不同时调整调度、引擎模式或工具放行条件。
4. 交回差异、改前失败与改后通过证据。协调员独立复核并安排独立子代理审核，检查敏感内容、旧回执、失败路径、未跟踪文件及完整测试。按[开发约定](../../AGENTS.md#每轮改动与交付)同步文档、提交和推送。新提交不会自动替换已安装的 CLI 或正在运行的监听器。

### R1 之后的接续顺序

计划与交接已在 `docs/worker-roadmap` 独立审核通过，基线测试 99 项通过。R1 收尾时先核对两份文档是否已包含本次增补，再合入实测记录，避免覆盖 R1.5 和 #9 的验收条件。

1. 等待当前轮次交回。先核实原始回执、完整差异、真实测试和授权提交，独立审核通过后同步计划及交接，按范围提交、推送并核对交付。回调本身只授权只读复核。`running`、`done`、`pending-review` 或已入队都不能单独作为下一轮的启动条件。
2. **R1.5** 建议用新任务 `r15-worker-labels`。派发前核对主干与 R1 交付提交、同名任务和工作树，避免重复开窗。当前 CLI 尚无 `--title`，不要给现有 Worker 改标签。重点核对 `src/workers.mjs` 生成名称、`src/github-tasks.mjs` 传入可信任务信息、`src/watch.mjs` 失联查找与受管排除、`src/worker-cleanup.mjs` 归属和回收。现有逻辑依赖旧格式，须同时兼容历史回执。先用隔离 Rex 验证重名、手动改名、重启及新旧版本混用。
3. **#9** 核对最新正文与当前任务版本，按 R4 分开准备默认权限修复和可选授权方案。不得复用已失效的旧请求。计划记录、复核通过和用户选择的显示名均不能授予 `always-proceed`。R2 单独处理旧任务替换与并发。

### 真实环境观察（2026-12-30，修复前）

| 场景 | 已核实的结果 | 后续处理 |
| --- | --- | --- |
| #8 初审 | 已收到真实回调。Worker 原始报告自报成功，校验器把两个 40 位 Git 提交号判为敏感，最终只留下失败标志。内存对照中仅缩短其一仍失败，同时缩短才通过。 | R1 使用合成基线和 head 复现。原任务校验受阻，未进入自动复核。后续独立审核单独记录。 |
| [#9](https://github.com/soimy/workmux-callback/issues/9) 正文更新 | 旧版复核已入队，轮询器随后按 Issue 编号替换了任务。旧请求到达时按 ID 查找失败。两版正文摘要分别与两条任务记录吻合。 | R2 保留替换关系。另由 R4 解决 agy 权限继承。 |
| 并发与 [#10](https://github.com/soimy/workmux-callback/issues/10) | 采样时 #8 受阻、#10 待复核，GitHub 层两项均为 `claimed`，并发占用 2/2，新版 #9 等待。 | 状态会随 PR 和轮询变化，先回读。不得据此重派、批准方案或释放活动执行者。Vitest 在 R5 单列。 |
| agy 1.6.6 | 仅本轮显式设置 Neon High 与 `request-review` 后完成接收。14 次读取中有一次访问不存在的 `test/workers.test.mjs`，原生记录为文件缺失，适配器遇工具错误即停止。 | 单次启动参数不代表已支持仓库级授权。R3 做交互，R4 验证权限与可恢复错误。 |
| DSH 0.4.0-rc.2 | 已接收，记录停在三个整文件读取请求。离线使用已安装的读取格式化器及事件输出器，三个结果均超过 `--json` 中间事件的单字段 8 KiB 限制。第一个结果为 8277 字节，截断标志触发回调终止。每次 50 行共 24 段可还原三个文件。 | 缺原任务最后一条输出，直接触发点仍待确认。该上限不适用于模型上下文或最终回答。R4 保留对不完整控制事件的拒绝。 |

后续核对时，#8 已合并，新版 #9 已获得执行名额并完成只读分析。已核对新版正文、任务轮次及基线。Worker 与建议协调员分别模拟四种初始化结果，共八组。两条路径均未显式设置 `toolPermission`，只有 `request-review` 被接收，`always-proceed`、缺失与未知值均在接收前被拒绝。此结果没有验证真实 CLI 的配置优先级、并发隔离或运行中撤权。旧 #9 和 #8 的闲置窗格经维护者确认已关闭，保留历史回执，未改写验收结论。

两次真实受限开发任务均保留干净工作树，未获得补丁、沙箱测试或验收证据。R3 前 agy、dst 标签页只显示一次性执行器状态。普通交互窗格监听与可接续的受管开发是两项不同的能力。

### 本仓库工作流

本轮独立子代理已审核 #8 相对主干的四个文件，核对了启动路径、回执机制、权限和文档链接，未发现合并阻塞项。此次审核单独进行，未改变原 Worker 结论。

- 从主 checkout 使用 Workmux。根目录 `.workmux.yaml` 指定 `main`、`.worktrees/`、Codex 主窗格和 25% 辅助窗格。本项目仅需 Node 标准库，不运行安装钩子或复制本地状态。受管 Worker 的目录、基线和权限仍由派发命令单独控制。
- #8 合并后，已核对本地部署副本、配置分支与远端的 `.workmux.yaml` 一致，备份原副本并快进主目录。配置现在由 Git 跟踪。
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
- 本阶段的合成验收未覆盖真人通知、活动 TUI 并发及真实模型的代码质量。后续真机结果见[当前接手点](#当前接手点)。

## 复核入口

- `bin/workmux-callback.mjs` 解析和限定参数。`src/workers.mjs` 负责任务、复核和交付，`src/worker-state.mjs` 保存本地状态，`src/worker-watch.mjs` 对账并通知。
- `src/headless-worker.mjs` 校验独立 Rex 进程，`src/headless.mjs` 读取引擎事件，`src/worker-receipt.mjs` 复核证据。重点检查绑定、轮次、目录、窗格、进程及报告是否一致。
- `src/development.mjs` 负责路径、原文、沙箱测试和内容摘要。检查真实退出码与 `.runner` 记录、`.progress` 摘要及独立核验的提交是否一致。不要根据模型自报完成验收。受阻时先查 `worker status`、工作树和进程，勿重发同一任务或直接清理。
- 使用 `git worktree list`、`git status -sb`、`git log -1 --oneline` 核对当前分支。测试只指向临时 HOME 与临时 Git 仓库，Rex 使用独立服务及明确会话与窗格。不要读取真实票据或改动全局 hooks。

## 最新主干兼容

2026-12-30，#4 已继续整合主干 `71f9223`，上面的 `577b1bf` 是前一轮记录。PR-A 已在 [#7](https://github.com/soimy/workmux-callback/pull/7) 单独开发。独立子代理审核通过，`node --test` 89 项全部通过。新回归覆盖 dst 进程归属变化、9999 毫秒不提醒和 10000 毫秒复核后提醒，保持不抓取窗格内容、不发键。若再合并监听器改动，保留 `snapshotAt`、`refreshDue`、引擎及目录身份复核和 Codex 专属读屏条件。
