# Workmux Callback

让一个主 Codex 对话接收多个 Git worktree 里子 Codex 的提问、审批请求和任务状态。你可以留在当前对话，由主 Codex 阅读问题、给出建议，再通过 macOS 通知决定何时切回 Rex。

```text
Workmux 状态 hooks ─┐
                    ├─ 本地监听器 → codex queue → 主 Codex
Rex 窗格事件 ───────┘       ↑                        │
                           └────── advise ──────────┘
                            ├─ macOS 通知
                            └─ 可选的单题代选
```

默认只提醒。审批、登录、自由输入和涉及取舍的问题交给人处理。收到完成事件只表示这一轮对话结束。

## 安装

适用于 macOS、Git、Node.js 22.13+、[Rex](https://www.superlogical.com/rex)、[Workmux](https://workmux.dev/) 和支持 `codex queue` 的 [Codex CLI](https://developers.openai.com/codex/cli/)。只使用 Node 标准库。

```sh
git clone https://github.com/soimy/workmux-callback.git
cd workmux-callback
node scripts/install.mjs --skill
export PATH="$HOME/.local/bin:$PATH"
```

安装器链接 CLI 和可选的 Codex Skill，保留这个克隆目录。去掉 `--skill` 即只安装 CLI。首次配置 Workmux 的 Codex hooks 请看[接入指南](docs/setup.md)。

## 在业务仓库启动

在业务仓库的主 checkout 打开 Codex。安装了 Skill 的新对话可以直接提出请求。

> 使用 $workmux-callback 检查本仓库的 Rex 会话，把子任务回调绑定到当前对话，只发提醒。

也可以从 Rex 终端手动启动。将两个占位符分别替换为子任务所在的 Rex 会话 ID 和主 Codex 对话 UUID。

```sh
rex session ls --json
workmux-callback doctor --session '<Rex 会话 ID>'
workmux-callback start --session '<Rex 会话 ID>' --thread '<主 Codex UUID>'
```

`start` 会打开不抢焦点的 `Workmux-Callbacks` 标签。让一个子 Codex 只回复“是否需要补充集成测试？”即可试收回调。在监听标签中按 `Ctrl+C` 停止。

## 使用边界

- 每个业务仓库绑定一个主对话和一个 Rex 会话。支持 Git 登记的仓内、仓外 worktree，无需把工具代码复制进项目。
- 只有显式加上 `--auto-choose`，主对话才可对有明确仓库依据的原生单选题代选。详见[代选条件](docs/setup.md#代选条件)。
- 监听器会读取目标窗格末尾，筛选后的题面可能进入主对话的模型上下文。通知可能显示在锁屏。请只在可信仓库和本机账户上启用。
- GitHub 评论、评审和 Issue 回调目前处于[设计阶段](docs/dev/github-callbacks.md)。

## 开发

```sh
node --test
```

[接入与排障](docs/setup.md) · [架构](docs/dev/architecture.md) · [GitHub 计划](docs/dev/github-plan.md) · [贡献约定](AGENTS.md)

## 来源与许可

工具从 [OpenClaw DingTalk Channel Plugin](https://github.com/soimy/openclaw-channel-dingtalk) 的本地开发流程中独立出来。感谢 YM Shen and contributors。采用 [MIT 许可](LICENSE)。
