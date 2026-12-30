# GitHub 仓库回调设计

**开发版已实现本地只读 REST 采集、独立回调和可选协作任务，完成合成数据验证。** 真实仓库试用、Webhook 和托管端尚未实施。进度见[实施与验收计划](github-plan.md)，使用方法见[接入指南](../setup.md#github-只读回调)。下文的候选方案不代表现有命令。

## 当前实现

- `src/github-api.mjs` 校验显式主机、Git origin 和 GitHub 数字 ID。只对固定路径执行 `gh api --method GET --include`。仅解析分页关系，下一页在原路径增加页号，不访问响应给出的其他地址。每轮重新验证仓库。鉴权、权限和身份错误可暂停订阅，限流遵守服务器的等待时间，网络错误使用带随机抖动的指数退避。
- `src/github.mjs` 使用主 checkout 的私有 `.local/workmux-callback/github.sqlite`。选择项目内的未跟踪状态目录，便于 workspace-write 协调员写回回执。每份数据库绑定主目录、主机和唯一仓库 ID。库内按类型、对象 ID 和动作去重。多仓库分别启用，多个 checkout 订阅同一远端不会跨目录去重。
- 基础采集每轮最多 33 次顺序请求，包含一次身份检查、五种列表各最多四页、最多十二个 PR 各一页。每页最多 100 条，预算用完留待下轮。单页可对相同请求复用 ETag。每页将事件与续页位置同时写入事务，末页才推进该来源的成功水位，下轮向前重叠 120 秒。正式评审轮转检查开放 PR 和近七天更新的已关闭 PR，优先近期变动，预留两个最久未检查的位置。已开始的评审分页和未核对的新行评可跨七天窗口补读。
- 首次订阅以本机时钟建立基线。Issue 和评论按创建时间筛选，评审按提交时间筛选。带评审 ID 的行评先暂存，等评审列表读完再分组。已识别为草稿的评审和关联行评须等到正式提交才进入待办。同一评审在尚未投递时可以刷新状态，已投递后的编辑与撤销不另行提醒。保留来源链接、作者、评审状态、筛选后的路径和位置，比较事件提交与最近取得的 PR 头提交。没有足够信息时标为未知。标题和正文不持久化、不送入模型。与基线同秒的事件、超过回查窗口的关闭 PR、翻页时发生的删除和排序变化可能造成漏报。
- 同一评审的事件按 PR 和评审 ID 合并，其他事件按编号和本地采集的 30 秒窗口合并。每次最多投递十组，优先要求修改的评审。未完成的评审分页延后该 PR 的相关组。跨批次迟到的评论可能单独提醒。
- `github route` 记录本机确认的协调员，`--deliver` 是每次发起轮询时的独立授权。每次投递前核对订阅版本与绑定。先持久预留批次，再向绑定 UUID 执行 `codex queue --resume`。主会话未加载时尝试唤醒，失败或未确认时阻止后续批次，不盲目重发。消息只含固定处理说明、可信 CLI 路径和随机批次号。通知只含仓库、编号、组数和投递状态。
- `github read` 和 `github ack` 核对调用线程、绑定和批次目标。重启把未决的发送标为未知，人工决定是否用 `github retry` 释放。已确认且批次建立超过 30 天后，在成功轮询时移除事件明细，保留去重键与批次状态。未确认待办不使用本地票据的五分钟超时。

### PR 初审和复审

复用开放 PR 列表，沿用普通事件的分组、投递和确认流程。`/issues` 中的 PR 和提前到达的评论只标记评审检查需求，不覆盖 PR 快照。同一轮开放列表按 PR 编号采用首次出现的记录，`pulls.scan` 随页保存，重启续页时仍能识别重复记录。翻页期间排序变化可能使某个 PR 暂时缺席，此时 `pulls.active` 置为 `NULL`，保留上次开放时的 head。只有明确读到关闭快照才中断比较。

- **初审**　首次取得开放 PR 快照时，若有有效 head 且 `created_at` 晚于 `subscription.pullBaseline`，按本机作者和机器人过滤规则生成 `pr-opened`。用仓库内 PR 编号去重，附作者、链接和 head。新订阅的起算时间与原基线相同。旧订阅在新版首次取得采集锁时补记起算时间，保留其他来源的基线、水位、已知 head、路由、待办和批次。
- **复审**　仅比较已知开放 PR 的相邻有效 head。缺失或无效的 SHA 不覆盖有效值，首次有效值只建立比较基线。关闭期间和重新开放的首个快照不触发复审。变化时记录 `pr-head`、PR 编号、链接、本机观测时间和 `before` → `head`，不附推送者，也不按创建者过滤。每次变化有独立 UUID，事件、head 和续页位置在同一事务提交。A → B → B → A 产生两条记录，再次 A → B 也保留。
- **快照限制**　只观察到两次读取的端点，轮询间隔内推送后恢复原 SHA 会漏报。没有额外的 commit、diff 或 CI 请求。标题、正文和提交消息不进入待办或摘要。

## 可选协作任务

[Issue #2](https://github.com/soimy/workmux-callback/issues/2) 的首版使用现有订阅、SQLite 和绑定。维护者在本机确定允许的动作。协调员负责判断、证据复核和执行，采集器只发 GET。没有脚本执行器、业务仓库 hook 或新的入站服务。操作方法见[接入指南](../setup.md#github-可选协作任务)。

### 本机授权

`github-policy.mjs` 在 checkout 外以主目录摘要命名私有策略文件，校验文件归属、权限、类型和链接数。启用、批准、撤销和恢复要求维护者本机终端，拒绝来自 Codex 线程的维护命令。绑定范围包括主机、仓库名、数字 ID、主目录、订阅版本、协调员和绑定文件身份。每次替换策略生成新 ID，旧任务不沿用。绑定校验仍要求相同 CODEX_HOME。预览只读打开数据库，不执行迁移。启用和任务执行核对 origin、远端仓库、维护权限、当前用户登录名与数字 ID。本人身份与过滤登录名独立。

`~/.workmux-callback/` 和 SQLite 属于本机可信状态。维护者必须保证当前系统账号、程序搜索路径、Git 配置、主目录与可信基线不受外部代码控制。终端检测和线程变量可防误操作，无法隔离同一系统账户内的恶意进程。主协调员和处理不可信输入的执行环境需要分离。工具没有提供容器、凭据代理或通用代码执行环境。

### 事件、调度和任务

- `events` 保留提醒语义。每个分页事务同步更新 `tasks`，每个编号一项当前任务，保存触发键、策略 ID、版本、最近 50 条有效反馈键、到期时间、方案、工作区和结果。只处理启用后新增的事件，不重扫待办。首次开放 PR 快照补入同轮先到的评论。行评仍等正式提交。Issue 只保存标题和正文的摘要指纹，过滤后的有效新评论可使原方案过期。不会保存外部正文。
- `--deliver` 成功轮询即检查到期任务，即使没有新事件或另有未确认提醒批次。基础请求计数之外，调度按需核对一次用户身份，最多处理 12 个到期对象，遵守读取限流。单个对象核实失败推迟再查。队列只含可信领取指令和任务 UUID。领取、提前审核、取消、恢复与批次回执相互独立。身份、分支或草稿状态不明时保留提醒并暂停协作。
- `waiting → sending → queued/unconfirmed → claimed` 分开预留和投递，崩溃遗留的发送中任务交人工核实。领取时复查远端。换号在同一事务中记录历史与继任关系。计时、草稿、待批准和待对账本身不占执行位，发布待对账时冻结该目标。已核实执行结束的 Worker 可释放名额并保留待办。换号、过期或撤权无法终止进程，执行不明时仍占位，旧结果不能经本工具发布。详见[任务替换与执行位](architecture.md#github-任务替换与执行位)。
- PR 只读审核可用 `finish` 结束。初审看完整差异，复审带最近已审 SHA。本人 PR 可按新的外部反馈再审。修复另需本地登记编号与分支、一致的本人账号、同仓库可写权限和未保护分支。已审核和已自动推送的 SHA 记入 `publications`。按整个 PR 最多两轮修复，推送回读即记账。
- Issue 先私下 `propose`，进入 `approval`。方案摘要绑定策略、编号、内容指纹、提案文本、随机值与 24 小时有效期。仅本机维护者可把特定摘要写入策略。审批后重新调度 `implement`。更改方案必须重新提交。实质性变化的判断和实际测试由协调员负责，CLI 无法自行判断自然语言方案和代码是否一致。

### 写入与恢复

只有绑定协调员能调用开发和发布入口。可选的 [独立 Worker](architecture.md#独立-worker) 在领取后另行派发，协调员检查交付物和测试记录后才能继续发布。Workmux 准备阶段无窗格、无创建钩子、无文件复制，固定本地执行，核对 Git 登记路径、基线提交和干净状态。外部 PR 不提供开发工作树。发布前复查目标、最新 HEAD、权限和工作树，限制提交为受检基线之后的后代。本人分支普通推送。Issue 使用空期望值的 Git 租约，只允许从不存在的引用创建新分支。检测到关联线索、同名 PR 或不完整时间线时停止。

每次外部写入前持久化 `reconcile`，推送读回确认进入 `pushed`，随后单独预留 POST。Review 绑定提交，只允许 COMMENT 和 REQUEST_CHANGES。关联 PR 使用 Refs 引用 Issue。以任务标记、账号、仓库、分支、SHA 或评审状态回读，成功后进入 `done`。不确定时人工 `reconcile` 只 GET，不重复写入。未能确认的写入保留冻结状态，需要核对远端。GitHub 和本地数据库之间没有分布式事务，最后一次检查与远端生效之间仍可能变更。轮询只能看见快照。多份 checkout 不共享并发和去重记录。

## 设计范围与候选方案

## 使用场景

维护者在主对话中收取指定仓库的新 Issue、PR 初审和复审提醒、讨论区评论、代码行评论和正式审核意见。一个 Review 内的多条评论合并成一条提醒，附原始链接、涉及的文件、建议和待确认项。即使还没有对应 worktree，也要能按仓库找到主对话。首期只读取 GitHub 数据，主机无需公网地址或端口映射。

## 接入方案

| 方式 | 适用阶段 | 约束 |
| --- | --- | --- |
| 本地 `gh api` 增量读取 | 首期，小规模仓库 | 主机主动出站。目标间隔 60 秒，受分页、网络和配额影响。离线后需补拉 |
| `gh webhook forward` → 本机回环地址 | 开发联调 | 需要 Webhook 管理权限和官方扩展。每库同时只能有一个转发，GitHub 仅支持开发测试。退出后核查临时 hook |
| 仓库 Webhook → Cloudflare Worker → 持久队列 → 本机主动领取 | 多仓库或长期低延迟 | 需部署公网接收端及独立密钥。接收端校验签名，按仓库分区，主机通过 HTTPS 出站领取并确认 |

GitHub [推荐使用 Webhook 减少轮询](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)。首期以无需部署和只读权限为优先，严格控制请求预算。不要把[个人通知](https://docs.github.com/en/rest/activity/notifications#list-repository-notifications-for-the-authenticated-user)当作仓库全量订阅，也不要依赖可能显著延迟的 [Events API](https://docs.github.com/en/rest/activity/events)。转发器的限制见 [GitHub CLI 测试说明](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/using-the-github-cli-to-forward-webhooks-for-testing)。

## 事件来源与覆盖

以下 REST 路径相对 `/repos/{owner}/{repo}`。Webhook 的事件名和 action 分开校验，见 [GitHub 事件定义](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。

| 目标 | Webhook 事件与动作 | 增量读取 |
| --- | --- | --- |
| 新 Issue | `issues` / `opened` | [`GET /issues`](https://docs.github.com/en/rest/issues/issues#list-repository-issues) 使用 `state=all` 和 `since`，排除有 `pull_request` 字段的条目，按创建时间与 ID 识别新增 |
| 新 PR 和 head 变化 | `pull_request` / `opened`、`synchronize` | `GET /pulls?state=open` 以创建时间、PR 编号及相邻有效 head 识别 |
| Issue 和 PR 普通评论 | `issue_comment` / `created` | [`GET /issues/comments`](https://docs.github.com/en/rest/issues/comments#list-issue-comments-for-a-repository) 用 `issue_url` 得到编号，关联 Issue 对象区分 PR |
| PR 行级评论及回复 | `pull_request_review_comment` / `created` | [`GET /pulls/comments`](https://docs.github.com/en/rest/pulls/comments#list-review-comments-in-a-repository) 保存文件、行号、回复关系和 `pull_request_review_id` |
| PR 正式评审 | `pull_request_review` / `submitted` | [`GET /pulls/{number}/reviews`](https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request) 按 PR 分页，处理已提交的通过、要求修改及仅评论评审。跳过草稿 |

独立评审可能没有行级评论。定期枚举开放 PR，并在每轮优先核对新变动及近期关闭的 PR。评审列表无仓库级 `since` 参数，必须轮转核对，即使 PR 更新时间未变化。保存每个 PR 已见评审 ID 和状态，区分新增、编辑与撤回。仅使用 REST 快照可能看不到两次读取间被删除的内容或短暂的状态变化，不能承诺完整审计。CI 结果列为后续范围。

## 路由、去重与恢复

```text
REST 增量读取 ──────┐
开发用转发或托管队列 ─┴→ 规范化、按仓库去重 → 持久待办 → 按 PR 合并
                                                 ↓
                           主 Codex ← codex queue ← 固定的只读处理提示
                               ↓
                        建议、原文链接、macOS 提醒
```

- 本机显式登记 `host + repository.id → 主 checkout + 主对话 UUID`，另存可选的 `PR 编号 → worktree`。按仓库数字 ID 隔离同名分支、fork 和不同主机。未绑定或绑定失效只入待办，禁止转投当前前台会话。换绑时保留待办，需重新确认投递目标。
- 规范化最少字段包含来源、仓库 ID、事件类型、对象 ID、Issue 或 PR 编号、作者、动作、时间、审核状态、原文链接和可选文件位置。首期用 `host + repository.id + 类型 + 对象 ID + 动作` 作为业务唯一键。编辑类事件未来加入版本。Webhook 额外按 `X-GitHub-Delivery` 去重，REST 补拉与 Webhook 共享业务键。
- 新订阅记录首次基线时间，默认不重放历史。按来源分别记录成功水位，分页读完且事件持久化后才推进。下一次从水位前一小段重叠窗口读取，用业务键去重。同一时间戳、重启、翻页以及网络中断均不得让水位跳过未写入的内容。
- 建议把本地订阅、水位及待办放在用户私有状态目录下的 SQLite 数据库。尽量保存 ID 和链接，需要正文时再按只读权限读取。主对话短期票据与持久待办分开，待办不能因本地 5 分钟超时而丢失。终态区分已保存、排队中、已入队、已确认和投递结果未知。结果未知时先对账再重试。
- 同一 PR 以评审 ID 优先归并，缺失时按 PR 编号和短时间窗聚合，首期建议 30 秒。保留每条评论链接，标明是否仍针对当前提交。要求修改优先提醒，通过和普通评论可合并。作者和机器人过滤由本机配置，避免自触发。
- 顺序请求，支持分页、条件请求和每库预算。仅对完全相同的请求复用 ETag。收到限流响应时遵守 `Retry-After` 或重置时间，服务端失败使用带抖动的指数退避。拒绝访问或凭据失效时暂停该仓库并提示维护者。

## 权限与信任

本地用 `gh` 的当前登录身份读取明确选择的仓库，优先最小只读权限。禁止记录授权头、访问令牌或完整私有正文。评论、标题、文件名和链接均视为不可信数据。固定指令仅携带内部事件 ID，主对话只总结并给建议。通知默认只含仓库、编号和简短结论。只读提醒禁止调用本地代选、发键、执行评论命令、创建工作树或修改 GitHub。可选协作任务的授权边界见上文。

托管端使用原始请求体[校验签名](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)，核对仓库白名单和事件类型，持久入队后迅速响应。主机领取和确认使用独立凭据，设置领取租约、过期重投和隔离失败队列。GitHub [不会自动重投失败的 Webhook](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)，保留 REST 对账路径。公开服务的部署、仓库 hook 注册和密钥配置需要另行授权。
