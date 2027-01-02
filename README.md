# Workmux Callback

默认让一个主 Codex 对话接收多个 Git worktree 里子 Codex 的提问、审批请求和任务状态。你可以留在当前对话，由主 Codex 阅读问题、给出建议，再通过 macOS 通知决定何时切回 Rex。

```text
Workmux 状态 hooks ─┐
                    ├─ 本地监听器 → codex queue → 主 Codex
Rex 窗格事件 ───────┘       ↑                        │
                           └────── advise ──────────┘
                            ├─ macOS 通知
                            └─ 可选的单题代选
```

默认只提醒。普通子任务的权限等待先观察 10 秒，复核后仍在等待才提醒一次。提问、登录、错误和完成事件照常处理。审批、登录、自由输入和涉及取舍的问题交给人处理。收到完成事件只表示这一轮对话结束。

## 安装

适用于 macOS、Git、Node.js 26 LTS（至少 26.13.1）、[Rex](https://www.superlogical.com/rex)、[Workmux](https://workmux.dev/) 和支持 `codex queue --resume` 的 [Codex CLI](https://developers.openai.com/codex/cli/)。只使用 Node 标准库。

```sh
git clone https://github.com/soimy/workmux-callback.git
cd workmux-callback
node scripts/install.mjs --skill
export PATH="$HOME/.local/bin:$PATH"
```

安装器链接 CLI 和可选的 Codex Skill，保留这个克隆目录。去掉 `--skill` 即只安装 CLI。首次配置 Workmux 的 Codex hooks 请看[接入指南](docs/setup.md)。

## 在业务仓库启动

在业务仓库的主 checkout 打开 Codex。安装了 Skill 的新对话可以直接提出请求。

> 使用 $workmux-callback 检查本仓库的 Rex 会话。首次接入时把当前对话登记为协调员，启动监听，只发提醒。

也可以从 Rex 终端手动启动。将两个占位符分别替换为子任务所在的 Rex 会话 ID 和主 Codex 对话 UUID。

```sh
rex session ls --json
SID='<Rex 会话 ID>'
workmux-callback doctor --session "$SID"
workmux-callback bind --thread '<主 Codex UUID>'  # 每个主 checkout 首次执行一次
workmux-callback start --session "$SID"
```

在主 Codex 对话内用 `workmux-callback bind` 即可登记。以后从任意对话启动监听都沿用原协调员。`/resume` 切走后，新事件会尝试在后台唤醒它，待领取的回调合并处理。后台唤醒需要运行中的本机 Codex 守护进程，可能同时处理该对话原有的排队消息。旧版用户请先看[升级说明](docs/setup.md#更新或卸载)。

`start` 会打开不抢焦点的 `Workmux-Callbacks` 标签。可在隔离的测试工作树让一个新建的子 Codex 只回复“是否需要补充集成测试？”来试收回调。在监听标签中按 `Ctrl+C` 停止。要换绑，停止后在新主对话执行 `workmux-callback rebind`，再启动。

## 让独立 Worker 执行任务

在已绑定的主 Codex 对话中明确要求“使用 Workmux 编写文档并准备 Draft PR”。协调员确定范围和授权，Worker 在 Rex 后台独立分析、编写、测试。讨论、查询和轻量诊断留在主对话。

```sh
workmux-callback worker dispatch draft-docs --agent codex --session "$SID" --title 'R1 快速开始' --brief '编写快速开始，检查文档示例'
workmux-callback worker status draft-docs
```

Rex 标签和回执的 `label` 显示 `R1 快速开始 · 开发 · Codex`。后续操作用 `id`，这里是 `draft-docs`。`worker dispatch` 与 `github dispatch` 都可省略 `--title`，分别使用本地任务名和核实过的 GitHub 编号。只用协调员提炼的非敏感简称。标题不改变工作树、权限和审批。重试保留原名。不支持新标签的监听器对兼容任务沿用 `Worker-UUID`。原生 agy、dst 须核对监听器能力。详见[命名与找回](docs/setup.md#worker-标签与找回)。

审核或分析加 `--read-only`。看到 `running` 后即可继续使用主对话。`pending-apply` 表示交互修改提案等待协调员处理，`pending-review` 表示交付物等待独立复核。遇到 `blocked` 时保留现场，按原 ID 查看 `stage` 和可用的 `failure.stage`、`failure.code`。`delivery` 表示通知投递情况，`resource` 表示资源是否保留。详见[失败诊断](docs/setup.md#worker-失败诊断)。

GitHub 只读 PR 审核报告可以单独引用本轮派发时核实的完整基线提交号和 PR head。其他长标识仍受过滤，协调员的检查说明也沿用原限制。发布需要另行授权。

协调员用 `worker review draft-docs` 核对原始依据，独立复查后用 `worker verify` 记录完成。默认保留窗格。用 `worker resources --session "$SID"` 查看本会话各本地任务的回收状态。可由维护者在本机终端启用 `worker enable --auto-review --auto-cleanup --delay 600`，此后新派发的 Codex 任务在验收和 Workmux 的 `done` 状态都满 10 分钟后检查回收条件。前台或暂时无法辨认空输入框时延后重查。接管前确认 `worker keep TASK` 成功。原生 agy、dst 需另选引擎。可用 `worker resources --session "$SID" --retire` 预检历史 Codex 窗格。维护者可点名 `worker sweep NAME --retire`，或在启用自动回收时加 `--auto-retire` 处理以后取消、退回、失败和过期的任务。详见[复核与回收策略](docs/setup.md#复核与回收策略)。

### 合并本地 Worker 提醒

同一轮要派发多个任务时，可在绑定的 Codex 对话中建立[本地计划](docs/setup.md#本地-worker-计划与批次)。只有显式带 `--plan` 的任务使用批量提醒。等待交付时可以结束协调员回合。新版本监听器会合并待领唤醒，领取时过滤失效轮次。

```sh
workmux-callback worker plan guide --steps draft,tests,check:draft+tests --minutes 60 --parallel 2
workmux-callback worker dispatch draft --plan guide --session "$SID" --brief '核对并修正快速开始'
workmux-callback worker pending guide
```

声明计划只登记步骤、依赖和预算。仍需按授权逐项显式派发、独立复核和验收。已领取批次只按本机核实的验收进展延后处理提醒，不延长计划时限。

需要独立审核并跨回合继续时，创建计划可加 `--audit draft+review+fix+recheck`。审核者用 `worker inspect` 只读核对固定候选。退回后在新工作树修复，复审通过并验收对应提交后才释放依赖。按[独立审核与续接](docs/setup.md#独立审核与续接)区分 `worker next` 和普通只读批次。无需 persistent 模式，监听器不会自行派发或提交。

### R8 计划登记与一键编排（开发版）

[本机计划授权](docs/setup.md#r8-计划登记)支持 Codex、agy、dst 三后端平权分工（协调员、开发者、独立审核者任意组合，同一后端自动使用独立会话）。

**推荐一键入口（`workflow quick`）**：采用分级信任模型——在主分支任意 Codex / agy / dst 对话或本机 / Rex / SSH 终端中，无需手写 Grant JSON、无需手抄会话 UUID、也无需弹窗二次确认，一条命令直接驱动 Workmux 建树、多文件开发、独立只读审核、退回原树修复与 L0–L3 交付（零干扰已有 R7 绑定；受管 Worker 通过 `WORKMUX_WORKER=1` 与 linked worktree 硬禁止递归派工；GitHub 回调一律先产出只读分析报告，等待人类明确授权后再开启工作流）：

```sh
# 模式 C（默认，当前对话直接规划，0 次额外协调员调用）
workmux-callback workflow quick --dev dst --review agy \
  --files src/client.mjs,src/server.mjs --step-id timeout \
  --brief '统一超时默认值并保留 0 与 null' --test test/timeout.test.mjs --commit

# 模式 A（指定 --lead 由独立协调员自主拆解）
workmux-callback workflow quick --lead agy --dev dst --review agy \
  --allow src/ --goal '统一超时默认值并保留 0 与 null' --test test/timeout.test.mjs --commit --push
```

如需手动管理仓外 Grant 文件，仍可使用底层命令 `workflow authorize` / `submit` / `revise` / `run` / `revoke`。用 `workflow show NAME` 查看只读快照，用 `workflow watch NAME` 跟踪步骤、资源和用量。日常 R7 监听器保持冻结，不会自动启动 R8 宿主或操作 Git。

维护者也可为新增的本地 Worker 单独选择[短交接](docs/setup.md#短交接)。消息仅包含短引用、首项摘要和下一步。旧消息仍走原入口。

## 选择 Worker 引擎和执行方式

按任务所需的工具、授权和数据范围选择 Codex、agy 或 dst。三者都要核实本轮接收、独立复现结论并记录验收结果。先确认相应模型服务可以处理项目内容。

| 本地派发 | 可交办的任务 | 运行位置 |
| --- | --- | --- |
| `--agent codex`（默认，可省略） | 原生交互开发，或加 `--read-only` 做只读分析 | 开发用独立工作树，只读用可信主目录 |
| `--agent agy` 或 `--agent dst` 加 `--interactive --read-only` | 原生界面中的本地只读审核 | 从已提交的 HEAD 新建独立工作树 |
| `--agent agy` 或 `--agent dst` 加 `--interactive --edit FILE [--edit FILE ...] --test-file TEST` | 预先授权一至四个文件，每个文件提出一处精确替换 | 独立工作树，由绑定的 Codex 在本地应用和测试 |
| `--agent agy` 或 `--agent dst` 加 `--headless` | 一次性只读分析，或指定单个修改目标和 Node 测试 | 只读用可信主目录，受限开发用独立工作树 |

Codex 不传执行模式。升级后，旧的 agy、dst 命令必须补选 `--interactive` 或 `--headless`，两者不能混用。要保留原生界面，先核对[模型、版本与登录条件](docs/setup.md#多引擎接入与限制)，再按需选择一条。

```sh
workmux-callback worker dispatch audit-agy --session "$SID" --agent agy --interactive --read-only \
  --model gemini-4-neon-high --effort high --brief '读取 README.md 全文，核对快速开始'
workmux-callback worker dispatch audit-dst --session "$SID" --agent dst --interactive --read-only \
  --model deepseek-flash --effort max --brief '读取 README.md，核对快速开始'
```

原生 agy 启动时出现 `init/permission-required`，请维护者在原 Rex 标签页核实权限请求。用 `worker status TASK` 查看任务、标签、工作树和 `permissionWait.elapsedMs`。首次等待和超时各尝试一次本机通知。等待期限暂定 5 分钟，届时仍未核实接收就交还维护者，保留现场，不发键、代批或重派。详见[权限等待](docs/setup.md#agy-启动权限等待)。

如需[交互式受限修改](docs/setup.md#交互式受限修改)，先确认监听器支持 `edits: 1`。每个已跟踪的普通文件单独传一次 `--edit`，另指定一个测试文件，省略 `--read-only`。

```sh
workmux-callback worker dispatch fix-limits --session "$SID" --agent dst --interactive \
  --model deepseek-flash --effort max --edit src/min.mjs --edit src/max.mjs \
  --test-file test/limits.test.mjs --brief '逐一读取两个文件，修正上下界判断'
```

原生模型只读，须逐个成功读取目标。核对 `pending-apply` 和本轮授权后，原绑定的 Codex 协调员在本地明确执行一次 `worker apply fix-limits`，由程序复查原文、写入并运行指定沙箱测试。回调不得触发写入。`tested` 仅表示本地测试通过。返回 `blocked`、失败或中断可能留下部分修改，保留现场，不重试。

监听器确认 `pending-review` 后再独立复核差异和测试。经人工授权，由协调员提交并核对交付，再用 `worker verify TASK --commit SHA --checks TEXT` 记录验收。两种交互任务都要保持原窗格和会话，接管或追加输入后原轮次不能继续验收。

明确需要一次性执行时，使用 `--headless --read-only` 或下面的单文件命令。模型只提出一处替换，由本地执行器应用并运行指定测试。后台标签只显示执行状态。

```sh
workmux-callback worker dispatch fix-value --session "$SID" --agent dst --headless \
  --edit src/value.mjs --test-file test/value.test.mjs --brief '修正边界值'
```

`--include agy,dst` 仅用于监听已有普通窗格，派发 Worker 无需此选项。旧监听器绑定的空闲 agy 或 DSH 会话只能接收建议，GitHub 协作仍由已绑定的 Codex 处理。详见[多引擎接入与限制](docs/setup.md#多引擎接入与限制)。

## 使用边界

- 每个业务仓库绑定一个主对话和一个 Rex 会话。支持 Git 登记的仓内、仓外 worktree，无需把工具代码复制进项目。
- 只有显式加上 `--auto-choose`，主对话才可对有明确仓库依据的原生单选题代选。详见[代选条件](docs/setup.md#代选条件)。
- 监听器会读取普通 Codex 目标窗格末尾，筛选后的题面可能进入主对话的模型上下文。通知可能显示在锁屏。请只在可信仓库和本机账户上启用。
- GitHub 回调独立运行，无需 Rex 或公网入站。命令需要 GitHub CLI 的只读访问权限。

## GitHub 只读回调（开发版）

在业务主 checkout 中使用已登录的 `gh`。先检查当前安装的 `workmux-callback --help` 是否有 `github` 子命令。以下命令建立本地订阅并查看新增事件，不发送通知。

```sh
workmux-callback github subscribe OWNER/REPO
workmux-callback github poll
workmux-callback github pending
```

首次订阅从当前时间开始。新 PR 提醒初审，附编号、作者、链接和 head SHA。已知开放 PR 的 head 变化时提醒复审，列出观测到的旧 SHA → 新 SHA。两种提醒都无需评论。另支持新 Issue、Issue 和 PR 普通评论、行评及正式评审。

要通知已绑定的协调员，另行执行 `github route` 和 `github watch --deliver`。回调只读，不向 GitHub 写入。详见[操作和限制](docs/setup.md#github-只读回调)。

## 按仓库启用协作任务（可选）

默认只读。在已绑定、已订阅并确认路由的业务主目录，可以先预览策略。

```sh
workmux-callback github preview --as LOGIN --actions review,triage --minutes 60 --parallel 2
workmux-callback github tasks
```

预览不会开启任务。维护者在本机终端单独启用后，监听器按 PR 的最新 HEAD 重新计时，并将 Issue 方案私下交给维护者。对外评审、本人分支修复和 Issue 开发需要分别授权。确认提醒批次不会批准开发。详见[任务授权、撤销和恢复](docs/setup.md#github-可选协作任务)。

`github tasks` 分别显示领取状态和执行位。Worker 已确认结束后，待复核和待人工处理的任务仍保留，其他任务可以使用空出的名额。若原 Worker 是否结束还不明确，同一目标的新版本也会等待。旧回调返回 `superseded` 时立即停止，不沿用旧结论。

## 开发

```sh
node --test
```

[接入与排障](docs/setup.md) · [架构](docs/dev/architecture.md) · [GitHub 计划](docs/dev/github-plan.md) · [贡献约定](AGENTS.md)

## 来源与许可

工具从 [OpenClaw DingTalk Channel Plugin](https://github.com/soimy/openclaw-channel-dingtalk) 的本地开发流程中独立出来。感谢 YM Shen and contributors。采用 [MIT 许可](LICENSE)。
