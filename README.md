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

适用于 macOS、Git、Node.js 22.13+、[Rex](https://www.superlogical.com/rex)、[Workmux](https://workmux.dev/) 和支持 `codex queue --resume` 的 [Codex CLI](https://developers.openai.com/codex/cli/)。只使用 Node 标准库。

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
workmux-callback doctor --session '<Rex 会话 ID>'
workmux-callback bind --thread '<主 Codex UUID>'  # 每个主 checkout 首次执行一次
workmux-callback start --session '<Rex 会话 ID>'
```

在主 Codex 对话内用 `workmux-callback bind` 即可登记。以后从任意对话启动监听都沿用原协调员。`/resume` 切走后，新事件会尝试在后台唤醒它，待领取的回调合并处理。后台唤醒需要运行中的本机 Codex 守护进程，可能同时处理该对话原有的排队消息。旧版用户请先看[升级说明](docs/setup.md#更新或卸载)。

`start` 会打开不抢焦点的 `Workmux-Callbacks` 标签。让一个子 Codex 只回复“是否需要补充集成测试？”即可试收回调。在监听标签中按 `Ctrl+C` 停止。要换绑，停止后在新主对话执行 `workmux-callback rebind`，再启动。

## 让独立 Worker 执行任务

在已绑定的主 Codex 对话中明确要求“使用 Workmux 编写文档并准备 Draft PR”。协调员确定范围和授权，Worker 在 Rex 后台独立分析、编写、测试。讨论、查询和轻量诊断留在主对话。

```sh
workmux-callback worker dispatch draft-docs --session "$SID" --brief '编写快速开始，检查文档示例'
workmux-callback worker status draft-docs
```

`draft-docs` 是本次任务 ID。审核或分析加 `--read-only`。看到 `running` 后即可继续使用主对话。回调中的 `pending-review` 表示等待独立复核。遇到 `blocked` 时保留现场，按原 ID 查看 `stage` 和可用的 `failure.stage`、`failure.code`。`delivery` 表示通知投递情况，`resource` 表示资源是否保留。详见[失败诊断](docs/setup.md#worker-失败诊断)。

GitHub 只读 PR 审核报告可以单独引用本轮派发时核实的完整基线提交号和 PR head。其他长标识仍受过滤，协调员的检查说明也沿用原限制。发布需要另行授权。

协调员用 `worker review draft-docs` 核对本轮证据，另行 `verify` 才记录完成。默认只通知并保留窗格。维护者可在 Codex 外的本机终端按仓库启用 `workmux-callback worker enable --auto-review --auto-cleanup`。新任务完成复核后默认等 60 秒，只回收本轮专属窗格，保留报告、主目录和开发工作树。接管前用 `worker keep TASK`，详见[复核与回收策略](docs/setup.md#复核与回收策略)。

## 接入 agy 和 dst（实验性）

默认仍使用 Codex。可单独增加交互窗格监听，或从绑定的 Codex 派发本地只读分析。两种功能分别启用。

```sh
workmux-callback watch --session "$SID" --include agy,dst --dry-run
workmux-callback worker dispatch review-agy --agent agy --read-only --session "$SID" --brief '核对快速开始'
workmux-callback worker dispatch review-dst --agent dst --read-only --session "$SID" --brief '检查文档一致性'
```

派发前需要正式监听器。上面两条派发命令沿用一次性执行器。agy 通过 Workmux 上报工作与结束，dst 通过 Rex 上报完成、提问和审批等状态。二者都不读屏、不代选。后台的 dst 使用 DSH 原生 headless，独立于 dsh-tui 配置。

要在独立工作树的 Rex 后台标签中查看并接续原生 agy 界面，可显式派发本地只读审核。

```sh
workmux-callback worker dispatch audit-guide --session "$SID" --brief '读取 README.md 核对快速开始' \
  --interactive --agent agy --read-only --model gemini-4-neon-high --effort high
```

仅支持上述模型。`--effort high` 可省略，High 已由模型变体指定。至少需要一次 `read_file`，读取结果须与已跟踪文件全文一致，不支持交互开发或 GitHub。复核和验收前保持原会话打开。接管前先在维护者终端确认 `worker keep audit-guide`，追加输入后原轮次无法验收。详见[接入与限制](docs/setup.md#多引擎接入与限制)。

绑定的 Codex 还可以指定一个已有文件和一项已有 Node 测试。agy 或 dst 只提出替换内容，本地程序在专用工作树应用并测试。请先阅读[授权范围与限制](docs/setup.md#多引擎接入与限制)。

```sh
workmux-callback worker dispatch fix-value --agent dst --session "$SID" --edit src/value.mjs --test-file test/value.test.mjs --brief '修正边界值'
```

也可以将空闲的 agy 或 DSH 会话绑定为只读建议协调员。此模式由维护者在终端交办和复核，不能替代 Codex 的对话内派工、开发或 GitHub 路由。见[多引擎接入与限制](docs/setup.md#多引擎接入与限制)。

## 使用边界

- 每个业务仓库绑定一个主对话和一个 Rex 会话。支持 Git 登记的仓内、仓外 worktree，无需把工具代码复制进项目。
- 只有显式加上 `--auto-choose`，主对话才可对有明确仓库依据的原生单选题代选。详见[代选条件](docs/setup.md#代选条件)。
- 监听器会读取目标窗格末尾，筛选后的题面可能进入主对话的模型上下文。通知可能显示在锁屏。请只在可信仓库和本机账户上启用。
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

## 开发

```sh
node --test
```

[接入与排障](docs/setup.md) · [架构](docs/dev/architecture.md) · [GitHub 计划](docs/dev/github-plan.md) · [贡献约定](AGENTS.md)

## 来源与许可

工具从 [OpenClaw DingTalk Channel Plugin](https://github.com/soimy/openclaw-channel-dingtalk) 的本地开发流程中独立出来。感谢 YM Shen and contributors。采用 [MIT 许可](LICENSE)。
