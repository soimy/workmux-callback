# 新设备与新仓库接入

## 一台设备安装一次

安装 Git、Node.js 22.13 或更新版本、Rex、Workmux 和 Codex CLI。在 Rex 内的终端检查以下命令。

```sh
node --version
git --version
rex session ls --json
workmux --version
codex queue --help
```

确认帮助中包含 `--resume`。后台唤醒需要运行中的本机 Codex 守护进程，监听器与协调员要使用相同的 `CODEX_HOME`。建议使用专门的协调对话，唤醒可能连同其原有排队消息一起处理。

按 [Workmux 状态跟踪说明](https://workmux.dev/guide/status-tracking/) 检查 Codex 的 hooks。仅当缺失时运行 `workmux setup --hooks`，交互选择 Codex 并检查变更。按本机 Codex 的提示审阅 hooks。已运行的子对话可能需要重新启动或提交下一轮才能注册。

```sh
mkdir -p ~/Repo
git clone https://github.com/soimy/workmux-callback.git ~/Repo/workmux-callback
cd ~/Repo/workmux-callback
node scripts/install.mjs --skill
export PATH="$HOME/.local/bin:$PATH"
```

安装器不会修改 shell 配置。需要永久生效时将 PATH 设置加入自己的 shell 启动文件。安装后新开一个 Codex 对话加载 Skill。

| 位置 | 用途 |
| --- | --- |
| `~/.local/bin/workmux-callback` | 指向克隆目录中 CLI 入口的符号链接 |
| `$CODEX_HOME/skills/workmux-callback` | 传入 `--skill` 时链接 Skill，默认位于 `~/.codex/skills/` |
| 业务仓库中的 `.local/workmux-callback/` | 绑定时创建，保存协调员、监听 PID 和短期票据，目录内的 `.gitignore` 屏蔽本地文件 |

安装器可以重复运行，遇到其他文件或不同目标的链接会退出。也可以完全跳过安装，从业务仓库直接运行 `node ~/Repo/workmux-callback/bin/workmux-callback.mjs --help`。

## 每个目标仓库首次接入

1. 在仓库的主 checkout 打开 Rex 和主 Codex 对话。确认主对话可接收本机 `codex queue` 消息，且有权读写该项目的 `.local/workmux-callback/`。不要把子 Codex 的 UUID 当成主对话。
2. 用现有 Workmux 配置启动 Codex 子任务。新项目若需初始化，可将下方示例合入自己的 `.workmux.yaml`。保留已有的布局、命令和 hooks。如选用仓内 worktree，将 `.worktrees/` 加入业务仓库的忽略规则。
3. 用 `workmux status --json` 和 `rex session ls --json` 找到目标 Rex 会话。会话名可用，建议使用完整稳定 ID。一个会话可以包含多个仓库，工具还会核对 Git worktree、项目路径和窗格 ID。

```yaml
agent: codex
worktree_dir: .worktrees
panes:
  - command: <agent>
    focus: true
  - split: vertical
    percentage: 25
```

## 登记协调员和启动监听

在主 checkout 选择子任务所在的 Rex 会话。只读诊断和预览都不需要先绑定。

```sh
SID='替换为 session: 开头的完整 ID'
workmux-callback doctor --session "$SID"
workmux-callback watch --session "$SID" --dry-run
```

`doctor` 检查 CLI 能力、工作树、进程锁和本地绑定。预览只观察状态变化，跳过读题、入队、唤醒、发键和通知。按 `Ctrl+C` 退出预览。跨目录运行时可给任意子命令加入 `--repo /path/to/primary-checkout`。

每个主 checkout 登记一次。在指定的主 Codex 对话内执行 `workmux-callback bind`，或在普通终端明确指定主对话 UUID。

```sh
workmux-callback bind --thread '<主 Codex UUID>'
workmux-callback start --session "$SID"
```

只有 `bind` 和 `rebind` 在省略 `--thread` 时使用发起命令的 `CODEX_THREAD_ID`。请核实 UUID 属于这个主 checkout，登记只检查格式和本地绑定，无法确认该对话可用。`start` 与前台 `watch` 使用保存的目标，即使从其他对话启动也不改绑。可追加 `--thread` 核对已登记的 UUID，不一致时拒绝启动。缺失绑定时先执行 `bind`。

看到 `ready` 后核对监听数量。每个主 checkout 同时允许一个监听器。已有的完成状态不会重放，新增工作树会自动发现。使用 `/resume` 打开其他对话后，可以继续在同一窗格工作。监听器只向已登记的协调员排队并尝试后台唤醒，切换前台不会修改绑定。

停止时在对应的 `Workmux-Callbacks` 标签中按 `Ctrl+C`。重启只需执行 `start`。要更换协调员，先停止监听，在新主对话执行 `workmux-callback rebind` 或在终端执行 `workmux-callback rebind --thread '<新主 Codex UUID>'`，再启动。监听中拒绝换绑。更换目标不会迁移原会话的消息。

## 合并和过期

协调员收到的消息只包含固定说明和领取批次号。它在主 checkout 调用 `workmux-callback collect <批次 UUID>` 一次，取得仍有效的事件。领取之前的新事件合并到当前批次，同一窗格的状态改变会撤销前一条。已领取、已关闭或无有效事件的批次返回空数组，跳过即可。请勿从其他对话代领或翻查旧文件。

每条事件按自身到达时间计算。45 秒未领取完成状态或未回复问题会提醒用户，60 秒后不再代选，5 分钟后跳过。正常停止会撤销剩余事件。合并发生在本地，工具不改写 Codex 中已排队的消息。

## 代选条件

默认模式下主对话只能发送建议。需要代选时，在启动命令末尾显式追加 `--auto-choose`。每次启动独立授权。以下条件必须同时成立。

- Codex 正在显示可完整识别的原生单题单选菜单，没有附加笔记。题目明确询问本仓库的工具。普通对话末尾的问号只可能触发提醒。
- 主 checkout 与目标工作树的 `package.json` 中有一致的明确声明，菜单中有且只有一个对应工具。支持 `packageManager` 的 npm、pnpm、yarn、bun，`scripts.test` 开头的 vitest、jest、mocha 和 `scripts.format` 开头的 oxfmt、prettier。不会运行 package 脚本来推测答案。其他项目仍可用提醒模式。
- 主对话独立核实题意和仓库依据，允许的选项编号与回复一致。收到事件后 60 秒内，监听器再次核对 worktree、前台 PID、Rex 状态时间戳、题面和选项。只发送一个数字键。

审批、登录、权限、自由输入、方案取舍和多题一律交给人决定。若你也在操作窗格，建议保持默认提醒模式。终端状态检查和发键之间存在极短的竞争窗口。

## 验收和排障

| 测试 | 预期 |
| --- | --- |
| 让子 Codex 仅回复“是否需要补充集成测试？” | 主对话收到候选追问并建议，由你决定 |
| 计划模式中调用 `request_user_input`，询问“先修复还是先重构？” | 收到建议，菜单不变 |
| 声明了 pnpm 的项目中询问“本仓库默认包管理器是什么？”，选项 npm 和 pnpm | 默认只提醒，开启代选且主对话确认后可发送 pnpm 对应编号 |
| 一轮正常结束 | 主对话收到完成状态，测试通过与否需另行核验 |

- **0 scoped agents**　检查是否在主 checkout，Workmux 使用的后端是否为 Rex，目标窗格是否属于指定会话，子 Codex 是否至少开始过一轮。先确认 `git worktree list` 中有对应目录。
- **已入队但没有响应**　`queued` 只代表 CLI 接受消息。`unconfirmed` 表示入队后报告唤醒失败，`failed` 表示投递未确认。后两种情况会发本地提醒，不向其他对话转发。核对本机守护进程、协调员和 `CODEX_HOME`，到 Rex 处理紧急事项，勿重复投递或发键。
- **绑定无效**　核对主目录、`CODEX_HOME`、状态文件权限和 Git 跟踪状态。若搬迁仓库或本机配置，停止监听，妥善移走旧的 `coordinator.json` 后重新登记。
- **无横幅**　检查 macOS 通知权限、专注模式、锁屏预览。日志中的 `submitted` 只说明系统接受了命令。
- **没有题面**　终端尺寸、语言、版本或敏感信息过滤均可能影响提取。直接去原窗格查看。无需把原始屏幕内容复制进日志。
- **进程异常退出**　重启会检查旧 PID。先核实进程和目录归属，再处理遗留票据，切勿按 PID 文件盲目终止程序。若提示 `listener.pid.reclaim` 已存在，先确认没有正在启动、绑定或监听的进程，再移走这个遗留的临时锁。

## GitHub 只读回调

使用包含 `github` 子命令的版本，在目标 Git 主 checkout 执行。只用本机已登录的 `gh` 主动发起 GET，请最小化授予仓库元数据、Issue 和 Pull Request 的读取权限。没有入站端口、Webhook 或外部部署。每个主 checkout 单独保存一份订阅，不需要本地 Workmux 监听器运行。

### 先采集并检查

```sh
workmux-callback github status
workmux-callback github subscribe OWNER/REPO
workmux-callback github poll
workmux-callback github pending
```

- `subscribe` 核对 `origin`、GitHub 主机、仓库全名与数字 ID，记录本机时间作为基线，不重放更早的事件。支持标准 HTTPS、`git@host:owner/repo.git` 和 SSH URL。企业主机显式加 `--host github.example.com`。SSH 别名、带凭据或自定义端口的地址不支持。
- 可在订阅时加 `--ignore-author LOGIN` 忽略一名作者，或 `--ignore-bots` 忽略 GitHub 标注为 Bot 的账号。过滤适用于新 Issue、新 PR、评论和评审。提交变化不按 PR 作者过滤，因为无法据此判断推送者。只保存结构化元数据，跳过标题、正文、提交消息和 diff。文件名和作者仍可能涉及隐私。
- `poll` 执行一轮增量采集。`watch` 在前台循环采集，每轮结束后等待约 60 秒，按 Ctrl+C 退出。两者默认都不投递。同一 checkout 只能有一个采集进程，其他仓库可独立运行。跨目录可加 `--repo /path/to/primary-checkout`。
- `status` 显示订阅、待办数、路由、投递状态和退避截止时间。`pending` 提供待办分组和正在投递的明细，适合本机核对。带评审 ID 的行评等评审分页读完后才进入待办，已识别的草稿需等正式提交。请勿把私有仓库的输出粘贴到公开位置。

### 核对 PR 提醒

两种提醒都无需作者留言。可从 `github pending` 或已投递批次的 `github read` 中查看。

| 事件 | 触发条件 | 摘要 |
| --- | --- | --- |
| `pr-opened` 初审 | 基线后创建，首次在开放 PR 列表中看到且有有效 head | PR 编号、作者、链接和当时的 `head` SHA |
| `pr-head` 复审 | 已知开放 PR 相邻两次有效 head 不同 | PR 编号、链接和 `before` → `head`，不推断推送者 |

首次订阅时已有的 PR 静默建立基线。旧版订阅升级后，首次启动新版 `poll` 或 `watch` 时单独记录新建 PR 的起算时间，沿用原有 head、绑定、路由、待办和确认记录，无需重新订阅。已有 PR 缺少有效 head 时，第一次取得有效值只作比较基线。

普通推送、rebase 和强推都按 SHA 比较。两轮之间多次推送只报告起止 SHA，回到原值时无法察觉。只改标题、标签、评论或评审状态不会触发复审。评论和评审仍可独立出现。

### 显式开启提醒

先按上文登记协调员，确认其有权读写主 checkout 的 `.local/workmux-callback/`。确认允许 GitHub 回调唤醒该对话后执行以下命令。

```sh
workmux-callback github route
workmux-callback github watch --deliver
```

`route` 固定当前已登记的协调员，不会把发起命令的其他对话设为目标。`--deliver` 只对本次运行生效，也可用于单轮 `poll`。普通事件至少合并 30 秒，通常要到下一轮才投递。要求修改的评审优先。未绑定、绑定损坏或换绑后目标不一致时继续保存待办，暂缓提醒。换绑后重新确认 `github route`，再启动采集。

协调员通过 `github read <批次 UUID>` 读本地元数据，通过 `github ack <批次 UUID>` 确认领取。该回执和 Workmux 的 `collect`、`advise` 完全分开。GitHub 事件不能代选、发键、回复评论或修改仓库。只读提醒也可能唤醒原协调员的其他排队任务。

### 暂停和恢复

- `github pause` 阻止后续请求和新投递，正在执行的请求可能完成。`github resume` 恢复订阅资格，需重新运行 `poll` 或 `watch`。修改路由、暂停或取消订阅会让旧的前台循环退出。
- `github unsubscribe` 停止采集并解除 GitHub 路由，保留主协调员、历史、待办和水位。重新订阅同一仓库会补拉仍可见的事件，须重新指定过滤策略并确认路由。一个 checkout 不会复用另一仓库的数据库。
- `queued` 仅代表入队，`unconfirmed` 表示唤醒未确认，`unknown` 表示可能已经投递。崩溃遗留的 `sending` 在下一次采集启动时转为 `unknown`。每个订阅只允许一个未确认批次，避免重复唤醒。先对照 `github pending` 和原协调员，已收到则在原目标确认。只有人工确认需要重发时才用 `github retry <批次 UUID>` 将该批次放回待办，下次启用投递时可能再次提醒。旧目标无法接收且决定改投时，先确认新路由，再手动释放旧批次。
- 遇到限流时查看 `retryAfter`。访问被拒绝、origin 不符或仓库 ID 改变时自动暂停订阅，`watch` 以非零状态退出。检查 `gh` 登录身份、权限和 `origin`，切勿把令牌写入命令输出或提交到项目。长分页、网络故障或 API 快照之间的删除可能导致延迟或漏报。

## 更新或卸载

先停止监听，再回到工具克隆目录。升级可执行 `git pull --ff-only` 和 `node --test`。从每次启动指定目标的旧版升级时，先检查原协调员积压的消息，再在目标主 checkout 执行一次 `bind` 并启动监听。旧提示可能仍由 Codex 交付，已经关闭或过期的票据直接跳过。升级不会接管旧进程、清空队列或继承代选权限。卸载命令只移除指向当前克隆的链接，保留项目和本机的 Workmux hooks。

```sh
cd ~/Repo/workmux-callback
node scripts/install.mjs --uninstall --skill
```
