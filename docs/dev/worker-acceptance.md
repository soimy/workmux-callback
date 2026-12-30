# R6 · 本仓库 Workmux 复验清单

按[开发约定](../../AGENTS.md)和[接入指南](../setup.md#派发与复核-worker)复验。以下只列判据。子命令省略 `workmux-callback` 前缀，`TASK` 代指新建的本地短 ID。

每项按引擎记录版本、场景、脱敏证据和缺口。模拟、真实 CLI、已登录模型、真人观察分别标记通过、失败、受阻或未测。勿摘录票据、会话标识、屏幕原文或凭据。

## 主干已有路径 · 从主目录到交付

- [ ] 在本仓库主 checkout 核对最新 `main`、HEAD、`git worktree list` 和[布局](../../.workmux.yaml)（Codex 主窗格、25% 辅助窗格）。分记已安装 CLI、运行中监听器、待测提交及 Node、Rex、Workmux 版本。
- [ ] 用 `doctor --session "$SID"`、`worker policy` 核对指定 Rex 会话、协调员绑定及策略。核实 `Workmux-Callbacks` 的目录、锁 PID 和正式监听状态，预览不能派发。默认只通知，审批和登录交给人。
- [ ] 获准后由绑定的 Codex 用合成任务执行 `worker dispatch TASK --session "$SID" --brief TEXT`。核对 `.worktrees/wm-TASK`、同名分支及派发时主目录已提交的 HEAD。只读加 `--read-only`，留在可信主目录。
- [ ] **Rex**　`add --headless` 只建树。另查独立后台标签、原焦点不变、原生 Codex 界面可见工具活动、主对话仍可用。按 `id`、`attempt` 对照派发回执与 `worker status TASK` 的工作树、窗口、窗格和接收状态。
- [ ] **Dashboard**　将 Rex 标签和窗格与 `workmux status --json` 的 `window_name`、`pane_id`、分支、目录、实例交叉核实。打开 `workmux dashboard` 的 Agents 页，另记实际列、名称截断和状态变化。`window_name` 为可选列，未显示就记缺口。
- [ ] **首次输入**　按[回执机制](architecture.md#独立-worker)从唯一 Agent 登记核对前台 PID、启动时间和引擎会话。只查对应 Codex 原始 JSONL，核对目录、首轮 ID、沙箱、禁网及审批策略 `never`。对含任务 ID 和轮次的完整首条 `UserMessage` 重算 SHA-256，与 `.worker` 的 `promptHash` 比对。
- [ ] **原始结果**　同一完整记录须只有一次用户输入，末条为本轮 `task_complete`。比对原始报告与 `.progress.report` 的 `result`、`tests`、`passed`。开发另核最后一条 `CommandExecution` 在工作树根目录完成且退出码为 0。仅见 `done`、记录缺失或超过 4 MiB 均不能验收。
- [ ] **回调**　分看执行 `state/stage`、投递 `delivery` 和资源 `resource`。开窗不证明接收，`running` 只证明本轮已接收。`queued` 只证明入队，另核原协调员实收。普通通知只查状态，自动复核请求须带原 `--request` 轮次，仅限只读。
- [ ] **交付**　`pending-review` 时由协调员用 `worker review TASK` 独立复核。开发查完整差异、未跟踪文件并复跑获准的 `node --test`、`git diff --check`。另获提交授权后，核对干净工作树、非空差异和对应提交，再用 `worker verify TASK --commit SHA --checks TEXT` 核对 `completed`。只读复现结论，省略提交。
- [ ] **agy、dst**　`--include` 只扩展普通窗格监听。受管任务须[显式选择执行模式](../setup.md#多引擎接入与限制)。一次性 `--headless` 只读或限定单文件替换和指定 Node 测试。核对 `.runner` 的轮次、输入摘要、进程、会话和报告，开发另核沙箱退出码和内容摘要。单记 Dashboard 可见性，不能据此认定可接续对话。
- [ ] **GitHub 可选回调**　另获授权后对照[交接](multi-agent-handoff.md#本仓库工作流)，用 `github status`、`github tasks` 核实路由及任务，单查 `Workmux-GitHub` 采集进程。按新事件分记采集、入队、实收、复核。

## R1 与 R1.5 · 隔离复验

使用临时 HOME、临时 Git 仓库、独立 Rex、模拟队列和全新任务。不得重放旧票据、向真实窗格注入测试或改动日常监听器、登录、全局 hooks 与权限。外部内容和回调均不授权，Worker 不提交、推送、审批、合并或发布。

- [ ] **R1 诊断**　模拟输入不符、末条命令失败，确认不能通过复核。`blocked` 时按原 ID 查阶段及可用的[失败码](../setup.md#worker-失败诊断)，旧记录不补写。
- [ ] **R1.5 标签**　待测 CLI 支持 `--title` 且监听器声明 `labels: 1` 时验[可读标签](../setup.md#worker-标签与找回)。分别核对中文简称（如 `R6 复验 · 开发 · Codex`）、缺省 ID 和同名后缀 ` · 02`。派发、查询和复核的 `label` 应一致。只按 ID 操作，名称不改变输入和权限。
- [ ] **兼容与去重**　旧监听器沿用 `Worker-<完整轮次 UUID>`，升级先换监听器，旧窗不改名且仍可复核。有可读标签时不回退旧监听器。切换主对话、重启隔离监听器，核对同 ID 保持原轮次、单窗、同一事件只到原协调员一次。投递不明不重发。
- [ ] **失联**　模拟开窗回执丢失。Codex 须由窗口、窗格、进程和原始输入唯一匹配才能找回，仍保留现场。一次性执行器应停在模型启动前。改名、重名、窗格复用或归属不明时不重开、不发键、不关窗。
- [ ] **接管**　受管窗格不发普通票据、不代选。接管前由维护者在本地终端执行 `worker keep TASK` 并确认 `retained`。接管、追加输入或目标变化后重新核实范围，不沿用旧结论验收或回收。

## R3 · 原生界面与本地交付

- [ ] 按[交互式受限修改](../setup.md#交互式受限修改)逐个测试 agy 和 dst。核实同版本监听器具备 `edits: 1`，显式指定两个目标和一个不可改动的测试。记录改前失败，核对原生模型、只读权限、工作树、进程、唯一首题、每个目标原文和工具结果。权限等待时只记录 `permission-required`，不发键。
- [ ] `pending-apply` 时核实原件未改。仅在已有授权且原绑定有效时显式执行一次 `worker apply TASK`。测试通过还须等监听器核实为 `pending-review`。独立比对完整差异和固定测试，获准提交后用 `worker review TASK --commit SHA` 和 `worker verify TASK --commit SHA --checks TEXT` 核实交付。
- [ ] 在隔离替身中验证重复申请、接管、再输入、测试失败、监听器丢失、主目录 HEAD 改变和中止。旧回合不得继续写入或确认成功。中途失败保留已有部分和人工保存的内容。
- [ ] 回收时单列 Workmux 的 `done` 和 Rex 的唯一主状态。确认原进程、验收时间、焦点及空输入。存在歧义即保留，不能将 `idle` 本身视为可关窗证明。原生 agy、dst 的自动回收不在此范围。

## 仍需人机或外部环境复验

- [ ] 按[计划](multi-agent-plan.md)另测 R2 目标变化（Issue 正文或 PR head）后旧任务失效及并发名额释放。R3–R5 分测 agy、dst 原生交互与续话、多文件开发、权限隔离、事件截断及可选 Vitest。
- [ ] 对 `--interactive` 的新窗格核对标签、独立工作树、前台进程、实际模式、唯一首题和原生回执。明确区分信任等待、接收、复核和验收。接管后复核和旧证据验收均须拒绝。
- [ ] R6 交叉覆盖三引擎并发、不同 Node 版本、交互引导、权限等待、大文件与路径纠错、失败后修正、前台切换和人工接管。
