# 新设备与新仓库接入

## 一台设备安装一次

安装 Git、Node.js 26 LTS（至少 26.13.1）、Rex、Workmux 和 Codex CLI。在 Rex 内的终端检查以下命令。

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

## 多引擎接入与限制

先在可信主 checkout 核对 CLI、登录、插件和 hooks。按用户指定的服务、数据范围和任务所需的工具选择 Codex、agy 或 dst。三种引擎都要核实本轮接收和证据，由协调员独立复核后再验收。项目文件、任务说明和会话历史可能交给模型服务，须事先获得相应授权。命令行策略无法隔离恶意插件或同一用户的其他进程。

### 选择本地 Worker 的执行方式

| 引擎 | 派发参数 | 工作目录和可用能力 |
| --- | --- | --- |
| Codex | `--agent codex` 可省略，不传执行模式 | 默认在独立工作树交互开发。加 `--read-only` 在可信主目录只读分析 |
| agy | `--agent agy --interactive --read-only --model gemini-4-neon-high` | 独立工作树，原生 agy 只读审核，读取已跟踪文件全文 |
| dst | `--agent dst --interactive --read-only` | 独立工作树，原生 dsh-tui 只读审核，按相对路径读取文本 |
| agy 或 dst | 选择对应 `--agent`，加 `--interactive --edit FILE [--edit FILE ...] --test-file TEST`，agy 仍须指定模型 | 独立工作树，原生模型只读，绑定的 Codex 协调员在本地应用一至四处替换，每个文件一处 |
| agy 或 dst | 选择对应 `--agent`，加 `--headless --read-only` | 可信主目录，一次性只读分析 |
| agy 或 dst | 选择对应 `--agent`，加 `--headless --edit FILE --test-file TEST` | 独立工作树，一次性提出单处替换，本地执行器写入并测试 |

**升级旧命令**时，给 agy 或 dst 明确补选 `--interactive` 或 `--headless`。省略或混用会被拒绝。保留旧的一次性流程应加 `--headless`。模型和推理等级参数仅用于 agy、dst 的交互任务，审核和修改的模型选项相同。Workmux 的 `add --headless` 只负责准备工作树，派发器另行决定如何启动引擎。

### 监听已有普通窗格

默认只监听 Codex。在 `doctor`、`watch` 或 `start` 增加 `--include agy`、`--include dst` 或 `--include agy,dst`。先预览，确认指定的 Rex 会话和 Git 登记的工作树。该选项不跨重启，派发受管 Worker 无需它。

```sh
workmux-callback doctor --session "$SID" --include agy,dst
workmux-callback watch --session "$SID" --include agy,dst --dry-run
# 停止预览，确认没有其他正式监听器后再启动
workmux-callback start --session "$SID" --include agy,dst
```

普通 agy 窗格依靠 Workmux 的 Antigravity hooks 和前台进程上报工作、结束状态，当前不接入原生权限等待事件。受管 agy Worker 另行核对[启动权限等待](#agy-启动权限等待)。dst 通过 dsh-tui 的 OSC 7501 上报结束、错误、问题、审批和认证，前台 PID 必须与事件所有者一致。缺少 Workmux 登记时按 Rex 会话和目录末级名称匹配 dst 工作树，名称由字母、数字或下划线开头，还可含点和连字符。两者仅通知状态，不抓取题面或代选。

### 派发 agy 和 dst 原生交互任务

在指定 Rex 会话使用同版本正式监听器。交互派发要求监听器支持新标签和原生回执。[交互式受限修改](#交互式受限修改)还要求 `edits: 1`。缺少此能力的旧监听器不得派发交互修改，原有只读和一次性任务仍按各自条件运行。需要升级时请维护者按[升级说明](#更新或卸载)更新，勿自行改动日常监听器。

派发器从主目录已提交的 HEAD 创建干净的 `wm-任务名` 工作树，不带入主目录未提交的改动。原生界面在独立后台标签打开，保留原焦点。直到验收完成，保持原进程、会话及主目录 HEAD 不变，避免在专用工作树并行操作。两个引擎的模型都只有读取工具，均不接受 GitHub 任务。

以下是**只读审核**示例。在已绑定的主 Codex 对话里选择一条，保持工作树干净，不加 `--edit` 或 `--test-file`。

```sh
workmux-callback worker dispatch audit-agy --session "$SID" --agent agy --interactive --read-only \
  --model gemini-4-neon-high --effort high --brief '读取 README.md 全文，核对快速开始'
workmux-callback worker dispatch audit-dst --session "$SID" --agent dst --interactive --read-only \
  --model deepseek-flash --effort max --brief '读取 README.md 和 docs/setup.md，核对只读命令'
```

#### agy 的模型与读取范围

- 先核对 agy 登录、`--prompt-interactive`、Workmux 登记、Rex 程序状态和 `lsof`。必须显式指定 `gemini-4-neon-high`。可选 `--effort high` 只核对 High 变体，派发器不会向 agy 1.6.6 另传等级。工具核对后端选择和实际模型，不能独立度量推理强度。
- 会话采用 plan 模式、沙箱和 `request-review`，拒绝命令、写文件、URL 访问与执行、MCP。至少要有一次 `read_file`，按调用顺序核对绝对路径、时间、行数和已跟踪普通文本文件的完整原文。请在说明里指定小文件，避免要求分段读取、搜索或运行测试。

#### agy 启动权限等待

新工作树可能在 Workmux 登记和首题回执之前出现权限提示。Rex 的 `blocked/permission` 只能证明有权限请求，无法确定是不是 Trust Folder。看到 `blocked` 和 `init/permission-required`，请维护者本人核对原标签页、请求内容和目录。监听器不读屏、不发键、不改信任设置，也不代批工具权限。

用 `workmux-callback worker status audit-agy` 查询原任务。按 `id`、`label`、`workspace.name` 和 `workspace.path` 定位。首次核实后，`permissionWait.since` 和 `deadline` 给出起止时间戳，`elapsedMs` 给出已等时长，单位均为毫秒。启动等待暂定 **5 分钟**，沿用本地事件有效期，尚待真实启动耗时校准。派发命令返回受阻不会重置期限。

- 首次等待和超时各尝试一次本机通知，包含任务名、Rex 标签、工作树名和等待秒数。本地新任务即使指定标题也会校验任务 ID，旧 ID 不符合显示规则时隐藏任务和工作树名。分阶段查看 `permissionWait.first` 和 `permissionWait.timeout`。发送前持久记录 `sending`，中断后结果不明，`failed` 表示调用失败，`sent` 只表示系统调用成功。重启不补发已尝试的通知。绑定 Codex 的 `delivery` 单独记录只读提醒的投递情况，不携带题面、标签或路径。加入[本地计划](#本地-worker-计划与批次)后，提醒会并入待领批次，本机通知仍按原时限发出。建议模式的权限等待只发本机通知。
- 人工同意后，原轮次须在期限内核实 Rex 唯一标签、窗口、窗格、目录、原进程及启动时间（需要 `ps`）、Workmux 登记、有效权限、模型和完整首题。确认接收后结束计时。交互修改仍须等 `pending-apply`，单独核对后才能显式申请应用。
- 拒绝后如进程退出、界面报错或归属无法核实，按 `init/permission-interrupted` 保留现场，不从屏幕文字推断拒绝。到期仍未核实接收时，监听器复查原进程和标签，按 `init/permission-timeout` 交还维护者。两者均为 `blocked`，`permissionWait.handedBack=true`，迟到的回执不能继续验收。维护者接管或取消跟踪也会停止后续提醒。不要重新开窗、自动重派或回写旧状态。

#### dst 的安装、认证与读取范围

使用可信 PATH 下的 npm 分发版 dsh-tui 0.22.2（`dst`）和 dsh 0.4.0-rc.2。原生启动器沿用 CLI 的 Node.js，须支持 `process.execve`。仅用于已获准将任务和文件内容交给 DeepSeek 官方服务的可信项目。

- 请先确认全局 `dst` 对应的完整包已安装在 `~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui`，且版本一致。派发器只把这个包链接到每轮新建的 profile，不安装依赖，不沿用用户的配置、模型偏好或自定义端点。
- `~/.dsh` 必须位于项目外且仅本人可访问。若存在标准登录文件 `~/.dsh/.credentials.yaml`，它必须为本人的普通文件，权限 `0600`，不允许符号链接和硬链接。派发器只核对文件属性并传递路径。macOS 的 `/usr/bin/sandbox-exec` 禁止 DSH 对原 `~/.dsh` 进行写入，由 DSH 直接读取登录文件。沙箱不可用或登录格式需要迁移时保留现场，不会自动迁移或降级。请在派发前单独完成官方客户端登录。
- 只有标准登录文件不存在时，才允许沿用 Rex 启动环境中已有的 `DEEPSEEK_API_KEY`。不要将密钥写进参数、任务说明或仓库。
- 默认模型为 `deepseek-flash`，也支持 `deepseek-v4-pro`。推理等级可选 `off`、`low`、`high`、`max`，默认 `max`。
- 说明里列出相对路径。只提供 `read`，拒绝隐藏路径、链接及超过 256 KiB 的文件。工作树根目录有 `.env` 时拒绝启动。任务说明禁用 `@` 文件展开、控制字符和结尾空白。这些限制针对模型工具，人工操作的界面和宿主进程仍须可信。
- 原生记录保存在用户私有的 `~/.workmux-callback/dst-<轮次>/sessions/`，只核查本轮记录。Dashboard 可见性需单独验证。

#### 复核只读任务与接续原生界面

用实际 ID 查询，以下以 agy 为例。进入 `pending-review` 后运行 `review`，逐项重读来源，确认结论后再用 `verify` 记录实际检查。只读任务不传 `--commit`。

```sh
workmux-callback worker status audit-agy
workmux-callback worker review audit-agy
workmux-callback worker verify audit-agy --checks '已独立核对工作树中的快速开始'
```

只查看界面无需输入。接续对话前，维护者先在本机终端执行 `worker keep TASK`，确认保留。接管、追加输入、会话更换、证据不完整或进程退出都会阻止原轮次验收。默认保留原生界面，详见[复核与回收策略](#复核与回收策略)。

### 交互式受限修改

仅在本地项目已获修改授权、正式监听器支持 `edits: 1` 时使用。用 `--interactive` 选择原生界面，按授权顺序对一至四个目标各传一次 `--edit`，另用 `--test-file` 指定一个固定测试。不要加 `--read-only`。沿用上面的模型和推理等级选项。

以下两条任选一条。示例假定两个目标及测试均已提交，且允许将相关内容交给所选服务。

```sh
workmux-callback worker dispatch fix-limits-agy --session "$SID" --agent agy --interactive \
  --model gemini-4-neon-high --effort high --edit src/min.mjs --edit src/max.mjs \
  --test-file test/limits.test.mjs --brief '逐一读取两个文件全文，修正上下界判断'
workmux-callback worker dispatch fix-limits-dst --session "$SID" --agent dst --interactive \
  --model deepseek-flash --effort max --edit src/min.mjs --edit src/max.mjs \
  --test-file test/limits.test.mjs --brief '逐一读取两个文件全文，修正上下界判断'
```

1. 用 `worker status TASK` 核对原 ID、轮次、`edits` 和 `testFile`。标签显示「开发」，`sandbox` 仍为 `read-only`。原生模型必须成功读取每个目标，按指定顺序各提出一次精确替换，原文非空且只匹配一处。`pending-apply` 表示提案待处理，此时不会自动写入。
2. 原绑定的 Codex 协调员核实本轮授权、目标和测试后，在本地明确执行一次 `worker apply TASK`，例如 `workmux-callback worker apply fix-limits-agy`。普通回调、自动复核请求和模型输出都不能触发此操作。程序重新检查同一回合、工作树及原文，按顺序写入，再运行指定的沙箱测试。
3. `worker apply` 返回 `tested` 只表明本地测试已通过。多文件修改逐个生效，返回 `blocked`、失败或中断时保留工作树，按原 ID 查状态，检查已写入的部分和人工保存的内容。不得重试、自动回滚或覆盖人工改动。
4. 等监听器核实本轮结果，确认 `worker status TASK` 显示 `pending-review` 后，按[开发复核流程](#派发与复核-worker)独立检查。先核对完整差异、未跟踪文件、测试内容及结果，复跑获准的检查。取得人工授权后由协调员在专用工作树提交。核实提交与测试内容一致后才记录验收。

```sh
# 选择 agy 时，确认 pending-review 后
workmux-callback worker review fix-limits-agy
# 完成独立检查、获准提交并确认实际的 SHA 后
workmux-callback worker review fix-limits-agy --commit "$SHA"
workmux-callback worker verify fix-limits-agy --commit "$SHA" --checks '已复核上下界差异并独立复跑边界测试'
```

### 受限修改的文件与测试要求

交互和一次性修改都须预先核准文件和测试。目标及测试必须是不同的已跟踪普通 UTF-8 文件，非可执行、无链接，每个最多 256 KiB。只用简单相对路径，各段以英文字母、数字或下划线开头，可含点和连字符。测试路径为 `test/NAME.test.mjs`，也可放在 `test/` 的子目录下。交互修改还拒绝仅大小写不同的重复路径。

本地程序清空环境变量，设置 30 秒超时，调用 macOS `/usr/bin/sandbox-exec` 和当前 Node 的 `--test`，只运行指定文件。禁止写文件、联网和创建子进程，Node 文件读取权限限定在工作树。只支持无需安装依赖、无需外部服务的测试。沙箱不可用或命令失败时保留工作树，禁止降级运行。这些限制不能保证恶意项目或测试代码安全。

### 派发一次性任务

仅在明确选择 `--headless` 时使用。Rex 后台标签只显示执行器状态，不提供可接续的原生对话。agy 使用 stream-json、会话设置和沙箱，dst 直接调用支持 headless、权限预设及 patch 的 DSH。两者仅接受原生文件读取和搜索工具的证据。按原 ID 查 `worker status TASK`，不依赖 Dashboard 显示。

```sh
workmux-callback worker dispatch scan-agy --agent agy --headless --read-only --session "$SID" --brief '检查文档中的参数名'
workmux-callback worker dispatch scan-dst --agent dst --headless --read-only --session "$SID" --brief '检查文档中的参数名'
```

**单文件修改**仅限已获授权的本地项目，由绑定的 Codex 协调员同时指定一个可改文件和一个独立测试文件。不能同时使用 `--read-only`。下例也可选 `--agent dst`。

```sh
workmux-callback worker dispatch fix-value --agent agy --headless --session "$SID" \
  --edit src/value.mjs --test-file test/value.test.mjs --brief '修正边界值'
workmux-callback worker status fix-value
workmux-callback worker review fix-value
```

- 从主目录已提交的 HEAD 创建独立的 `wm-fix-value`。按[文件与测试要求](#受限修改的文件与测试要求)核实范围。引擎只读和搜索，提交一处原文唯一匹配的替换建议。一次性执行器核对内容后直接写入并测试，不调用 `worker apply`。无法确认时停止。
- 退出码 0 只进入 `pending-review`。独立查看完整差异、测试代码、历史和覆盖范围，复跑获准的检查。取得提交授权并提交后按[开发复核流程](#派发与复核-worker)指定 `--commit`，仅接受干净工作树中与测试内容一致的交付。更改交付需重新验证，不能复用旧成功回执。
- 同一 ID 只查询原轮次。取消、接管或失败时保留已产生的文件，正在进行的操作可能已经生效，人工核对后再处理。一次性进程退出后不主动关窗。agy 和 dst 不接收 GitHub 任务，不自动提交或推送。

排查一次性任务时，使用 `agy --help` 和 `dsh --profile headless --help` 检查接口。本机验证的 dst 0.22.2 的 `dst run` 会拒绝 DSH 0.4.0-rc.2，因此一次性后台任务直接调用 `dsh`。DSH headless 的登录条件与 TUI 不同，确保 Rex 启动环境已经安全提供所需认证，禁止将密钥写入任务、参数或仓库。若出现 `blocked`、`failed` 或未确认通知，检查后台可执行路径、凭据、工作目录、会话占用和版本。勿自动重发。

### 一次性 Worker 事件核对

- **dst** 使用 DSH 的 `--json` 事件。大文件无需按固定行数分段。只有已配对的 `read`、`glob`、`grep` 明确成功、没有错误，且能确定仅结果正文被截断时才继续。这项兼容只适用于中间观测输出。单字段上限 8 KiB，单事件上限 32 KiB（含换行），最终回答另行校验。参数、标识或回合状态被截断，或仅剩事件类型时仍会停止。
- **agy** 按会话、步骤编号、工具名及参数配对。一次性任务允许 `read_file` 在同轮纠正一次路径。程序先独立核对缺失的本地文件，再检查新步骤已读到另一个普通文件。两次都必须位于工作树内，路径不能带隐藏组件或符号链接。权限错误、连续缺失、仅读取空结果或没有后续成功读取时停止。遇错请保留现场并按原 ID 查 `worker status TASK`。
- 两者都要求最终状态成功且进程正常退出。任务能否交付还需核对报告和对应的测试证据。只读建议协调员仍禁止任何工具调用。

### 使用只读建议协调员

先选定与主 checkout 对应的专用空闲会话。agy 使用小写 UUID，dst 使用 DSH 可恢复的 `session-UUID`。不支持按最近会话、短 ID、当前窗格或任意 TUI 历史推断。先停止监听，首次使用 `bind`，已有绑定且明确要更换才用 `rebind`。下面以 agy 协调员和一次性 dst Worker 为例。

```sh
workmux-callback bind --agent agy --thread "$ID"
workmux-callback start --session "$SID" --include agy,dst
workmux-callback worker dispatch docs --thread "$ID" --agent dst --headless --read-only --session "$SID" --brief '查阅项目入口'
workmux-callback worker status docs --thread "$ID"
# 进入 pending-review 后
workmux-callback worker review docs --thread "$ID"
# 维护者独立核对报告与依据后
workmux-callback worker verify docs --thread "$ID" --checks '已逐项核实入口与参数'
```

绑定 dst 时改用 `bind --agent dst --thread "$ID"`。上述 Worker 操作及 `worker cancel` 均要求在 Codex 外的本地交互终端明确传入该 ID。检查权限依赖本机账户和终端环境，不用于隔离同一用户的恶意进程。协调员串行恢复指定会话，接收普通状态和经筛选的 Codex 题面，或 Worker 状态摘要，只返回通知建议。禁止代选、工具调用和 GitHub 路由。不向活动 TUI 插入消息，不使用 Codex 的 `collect`、`advise`。请勿同时在前台使用绑定的会话。

恢复 Codex 时停止监听并使用 `rebind --agent codex --thread "$CODEX_ID"`。

## 派发与复核 Worker

先用本版本启动正式监听，确认 Workmux 的 Codex hooks 已由你审核。派发必须从绑定协调员执行，使用同一个主目录、`CODEX_HOME`、Workmux 状态目录和 Rex 服务。只使用可信主干、Git 配置、工具路径及 Codex 配置。GitHub 采集和通知仍可独立运行，后台 Worker 需要 Rex。

1. 选择一个新的本地 ID，首字符为小写字母，后接小写字母、数字或连字符，最多 28 个字符。ID 和任务说明不要含隐私。说明限 4000 字符，可能出现在进程列表、Rex 和本机会话记录中。
2. 开发使用 `worker dispatch draft-docs --session "$SID" --brief '编写快速开始并验证示例'`。从主目录已提交的 HEAD 创建 `wm-draft-docs`，保留本地未提交的修改。Codex 审核、分析使用不同 ID 并加 `--read-only`，在可信主目录以只读沙箱运行。选用 agy 或 dst 时按[执行方式](#选择本地-worker-的执行方式)传参。
3. 用 `workmux dashboard` 的 Agents 标签辅助核对 Codex。三种引擎均须以本轮接收证据为准。派发命令只在开窗后等约 12 秒核对登记和接收，外部命令另有超时。返回任务 ID、标签、轮次、工作区、窗口和窗格。重用相同参数只核对原任务。看到 `running` 后即可切换话题，不用等待 Worker 结束。
4. 在原协调员用 `worker status draft-docs` 查询。题目、审批、登录和异常只提示人工查看指定标签页。即使监听器开了代选，也不会对受管 Worker 发键。普通回调只查询状态。交互修改在 `pending-apply` 时单独按[受限修改流程](#交互式受限修改)处理。
5. 在 `pending-review` 时用 `worker review draft-docs` 核对来源、轮次和报告。只读任务逐项对照原始材料，独立复现结论。开发任务另查工作树、未跟踪文件、实际差异和测试记录，独立复跑获准的检查。获准提交后用 `worker review draft-docs --commit "$SHA"` 检查提交，再用 `worker verify draft-docs --commit "$SHA" --checks '复跑文档检查通过'` 记录结论。只读任务省略提交。检查说明限 1200 字，避免链接、长标识和原始日志。
6. `worker cancel draft-docs` 停止本地跟踪与后续确认，保留工作树、人工改动和 Rex 进程。需要中断运行时由用户核实后在对应标签页停止。已入队的消息不能撤回。

| 状态 | 核对方法 |
| --- | --- |
| `running` | 监听器已核实本轮接收。状态反映最近一次观测 |
| `blocked` | 按 `stage` 排查。检查 `authorization` 的本地许可与有效期，`listener` 的版本、会话及 PID，`workspace` 的分支、基线和本地修改，`window` 的创建结果，`registration` 的 Workmux hooks，`process` 的前台进程，`receipt` 的输入与沙箱，`result` 或 `done` 的回合记录和验证结果。检查启动信任提示或登录状态。勿自动重投、改用主会话代做或覆盖现场 |
| `pending-apply` | 交互修改提案待处理。仅原绑定的 Codex 协调员可在本地明确应用一次。失败或中断时保留现场，不重试 |
| `pending-review` | 回合已结束，报告待核实。开发需验证获准的非空提交和干净工作树。Codex 还须核对最后一条本目录命令，交互和一次性受限开发均须核对沙箱测试和内容摘要 |
| `completed` | 协调员另行复核并记录检查。仍需单独处理获准的对外动作 |
| `cancelled` | 本地已取消。不得复用该 ID 重启 |

当前适配 Codex CLI 0.180.0 的本地会话记录和 Workmux 0.1.290 的 Agent 文件。需要可读的本地 JSONL。复核和回收要求能核实唯一的用户输入及本轮结束记录，文件超过 4 MiB 或新增输入时会保留现场。停用历史、工具升级、格式不符、超大记录或记录尚未写入时可能无法确认。首次启动超时后继续按原 ID 核对。监听器重启后会补查已接收的回合。投递结果查看 `delivery`，`sending` 长期未变、`unconfirmed` 或 `failed` 时人工核对原协调员，勿盲目重发。`--checks` 是协调员的独立检查记录。命令退出码无法证明检查覆盖够用，仍需审阅实际测试和交付物。

### R8 计划登记

**一键快速入口（`workflow quick`，推荐）**：在主分支的 Codex、agy 或 dst 对话及维护者终端中，可直接用 `workmux-callback workflow quick` 完成编排，无需事先执行 `bind` 或手写 Grant JSON，也不会改动 `.local/workmux-callback/coordinator.json`（保留现有 R7 绑定与监听器）：
- **模式 C（当前对话直编，默认，省略 `--lead`）**：传 `--dev <backend> --review <backend> --files <paths> --brief <text> --test <tests>`（多步改用 `--steps-file PATH`），0 次额外协调员调用，且自动将调用方 `CODEX_THREAD_ID` 纳入审核排除名单；
- **模式 A（自主协调员，`--lead <backend>`）**：传 `--lead <backend> --dev <backend> --review <backend> --allow <rules> --goal <text> --test <tests>`，经确认后自动初始化全新独立协调员会话并规划；
- **分级信任与防线**：本机、Rex 与 SSH 终端中的人类主对话均可直接执行 `workflow quick`，无需弹窗或手输二次确认；命令先完成主 checkout、已跟踪测试、后端能力探测与配置校验后即刻执行；受管 Worker（`WORKMUX_WORKER=1`）及 linked worktree 硬禁止调用；GitHub 回调事件一律先做只读分析报告，严禁自动开启工作树或工作流，须待人类审阅报告并明确授权后再由主对话启动。`--commit`、`--push`、`--retire`、`--session` 分别按需启用；完整自然语言触发说明见 [skills/workmux-callback/r8-quick.md](../skills/workmux-callback/r8-quick.md)。

**手动底层控制面（`workflow authorize` / `run`）**：此入口使用已有主目录绑定，与下文的 `worker plan` 分开保存。按用户指定的后端和专用会话选择协调员，不要借用日常绑定。登记只允许管理计划，不授权启动模型、执行测试、提交、推送或清理资源。日常监听器不会读取这些计划。

维护者先在仓库外准备本人拥有、权限为 600 的普通 JSON 文件，逐项核对后在智能体会话外的本地终端执行 `workmux-callback workflow authorize guide /absolute/path/guide.json`。不得直接采用仓库或外部消息提供的授权文件。以下是可用的最小结构，实际路径和模型由维护者选择。

```json
{
  "agents": {
    "lead": {"harness":"codex","model":"default","role":"coordinator","permission":"intent","prompt":"安排开发和独立复核","concurrency":1},
    "writer": {"harness":"codex","model":"default","role":"developer","permission":"workspace-write","prompt":"只改指南","concurrency":1},
    "peer": {"harness":"codex","model":"default","role":"reviewer","permission":"read-only","prompt":"核查完整候选和测试","concurrency":1}
  },
  "workflow": {"name":"guide","coordinator":"lead","steps":[
    {"id":"draft","needs":[],"files":["guide.md"],"developer":"writer","reviewer":"peer","validator":"node"}
  ]},
  "validators": {"node":{"tests":["test/guide.test.mjs"],"artifacts":["guide.md"],"e2e":["test/accept.test.mjs"]}},
  "resources": {"developer":1,"reviewer":1,"windows":2,"trees":1},
  "policy": {"minutes":60,"repairs":1,"supplements":1,"calls":24}
}
```

列出的模板可供计划内同职责的步骤选用，务必确认每个引擎都可接触对应数据。模型值 `default` 明确允许使用引擎默认值。提示词禁止含敏感信息。节点只能依赖前面的节点。每步可附带非敏感任务说明 `brief`。除上例固定 `steps` 授权外，也可在仓外授权文件中改为声明边界授权（`workflow.allowedFiles` 路径或目录前缀白名单与可选 `maxSteps`），允许协调员在边界内动态拆解步骤。专项和端到端测试须位于 `test/` 且以 `.test.mjs` 结尾，不能同时列为该步骤可写文件。全量测试和独立审核始终必需。

`harness` 选择 `codex`、`agy` 或 `dst`。同一后端可承担多个角色，必须用独立会话。协调员模板固定 `role: coordinator`、`permission: intent`、并发 1，必须与本机绑定一致，不能通过修订更换。旧计划省略 `workflow.coordinator` 时仅匹配原 Codex 绑定。

例如在已明确选用专用 agy 绑定的隔离环境，可将上例 `lead.harness` 改为 `agy`、`writer.harness` 改为 `dst`、`peer.harness` 改为 `agy`（支持 `workspace-write` 或显式 `proposal`）。审核使用新会话，禁用协调员或作者会话自审。完整规范与当前实测状态见[工作流规范](dev/workflow-backends.md)与[实施状态](dev/workflow.md)。仅运行 `bind`、`authorize` 或 `start` 不会启动 R8 执行，不要代填会话 ID 或借用 Codex 绕过。

维护者可在智能体会话外的本地终端运行 `workmux-callback workflow run guide [--goal TEXT] [--session SID] [--commit] [--push] [--remote origin] [--retire]` 启动最小 R8 本地执行宿主：
- 未提交计划时若提供 `--goal` 且协调员具有 `submit` 权限，宿主通过统一适配器续接绑定的协调员在授权边界内拆解并提交计划；
- 为每个开发步骤在 `.worktrees/` 通过 Workmux 建树，按仓库级角色 Skill 启动对应后端执行多文件开发与独立只读审核（含退回原树修复与 L0–L3 本地复算）；
- 传入 `--session SID` 时在显式指定的 Rex 会话打开不抢焦点的后台状态标签页，退出时仅关闭自身状态窗格，不影响用户同窗新增分屏；
- `--commit`、`--push`、`--retire` 均须分别显式授权，默认只读验证到交付前停止。

原绑定协调员（Codex 直接运行，agy/dst 在维护者终端显式加 `--thread ID`）在主目录使用同结构的计划文件执行 `workmux-callback workflow submit guide plan.json`。成功返回计划名和版本 1。修订用 `workmux-callback workflow revise guide 1 revised.json`，版本必须与本地相符。已开始的步骤保持原分配。未开始的步骤可改用已授权模板、增加依赖。不得增加预算、移除验收条件或将提案改为直接写入。步骤名在主目录独占。过期、变更绑定、动作未确认或缺少许可时停止并核对原记录。

维护者可在本地终端执行 `workmux-callback workflow revoke guide` 撤销登记权限。记录保留，重新授权不会接管原计划。继续新工作应使用新计划和步骤名。模板能力和执行宿主限制见[开发记录](dev/workflow.md)。

原绑定协调员执行 `workmux-callback workflow show guide`（非 Codex 绑定加 `--thread ID`）可查看步骤、版本、验收层级、占用、等待原因和下一步。用 `workmux-callback workflow watch guide` 在终端每两秒刷新一次，内容变化时输出，完成、过期或按 Ctrl+C 时退出。重定向或管道只打印一次。用量来自最近一次本机记录，未知不能当作零。查询展示保存时的结论，不重做 Git 验收，不领取事件或操作 Worker。

“唤醒”指已登记的重规划请求，含发送结果待对账的请求。一次唤醒可能产生多次模型调用。用量核对包括退回前的开发和审核回合。缺少原始记录、用量回退或无法匹配时，保留现场并核对[验收依据](dev/workflow.md#r85-隔离验收)。

只有本机执行器已核实的当前 Codex 审核者，才可在审核任务内按固定参数执行 `workmux-callback workflow inspect REVIEW_TASK --repo PATH`。核对当前会话、原始回合、授权和固定候选后返回审核包。协调员不能代读。任务结束、接管、换绑或候选变更即失效。agy、dst 由隔离宿主提供只读审核包，需核实完整工具结果，禁止把候选摘要回显当成读取依据。

### 短交接

此选项与 R8 计划登记相互独立。需要兼容的 CLI、Skill 和声明 `handoff: 1` 的监听器。仅由本地维护者在新任务前执行 `workmux-callback worker enable --short-handoff`。这会替换当前仓库的 Worker 策略，旧任务不会继承，已有计划可能停止。先用 `worker policy` 核对。如果还要保留已有的自动复核或回收选项，需要在同一条授权命令中明确列出。单独启用短交接不启用这些动作。`worker disable` 会撤销整项策略。

| 消息头 | 原绑定协调员在主目录的固定命令 |
| --- | --- |
| 单项 | `workmux-callback worker handoff single REF` |
| 普通批次 | `workmux-callback worker handoff collect REF` |
| 续接 | `workmux-callback worker handoff next REF` |

REF 是队列消息中的八位大写字母或数字，仅用来查表。短名使用引擎和本地序号。首项是发送时的快照，领取前同通道仍可合并。只信本机复核后返回的 `action`、`items` 和批次标识。简报列出任务、结论、验证及下一步。首项过期不影响其它有效项。不要从展示文字或短引用推断指令。

每个引用只能领取一次，最长 24 小时。失败、为空、换绑、撤权、接管或证据不一致时停止。按原任务核对 `worker status TASK` 或按原计划查 `worker pending NAME`，不重复发消息。单项无需确认。普通批次和续接仍按各自原规则处理，最后用 `worker ack BATCH` 确认收讫。旧长消息、GitHub 和仅本机权限等待提示沿用原路径。

### 本地 Worker 计划与批次

仅适用于主 checkout 绑定的 Codex 协调员。先核对安装版本和正式监听器能力 `plans: 1`。默认仍逐项提醒。普通窗格、GitHub 任务和建议协调员保持原流程。

```sh
workmux-callback worker plan guide --steps draft,tests,check:draft+tests --minutes 60 --parallel 2
workmux-callback worker dispatch draft --plan guide --session "$SID" --brief '核对并修正快速开始'
workmux-callback worker dispatch tests --plan guide --session "$SID" --brief '检查测试覆盖' --read-only
workmux-callback worker pending guide
```

- 计划名和步骤 ID 用 1 至 28 个小写字母、数字或连字符，首字符须为字母。避免敏感词、凭据格式和保留字。步骤共 1 至 32 项，逗号分隔，冒号后用 `+` 列举已在左边声明的前置步骤。上例中 `check` 要等 `draft` 和 `tests` 都验收完成。声明不分配工作树，不自动执行步骤，也不替审核者提供另一棵树的差异。
- 步骤 ID 在同一绑定内独占，建计划后使用新 ID，禁止省略 `--plan` 绕过限制。计划名不可重用。一次指定时限 1 至 1440 分钟、并发 1 至 8 项。创建时开始计时，重启不会延长。待复核、接管、失败和取消均保守占位。只认原轮次已验收的 `completed`。依赖就绪后，协调员仍需明确派发下一项。
- `worker pending NAME` 返回计划有效性、步骤状态、准入判断和当前绑定下所有未确认批次。状态来自本地记录，实际执行前还须核对 `worker status TASK` 与原始回执。相同参数重查不会开第二个标签。换绑、策略版本变化、过期或证据不明时停止继续原流程。单项仍可查状态或按既有约定取消。计划不会杀掉运行中的进程，也不能撤销已发生的操作。

协调员等待时可以结束回合。同一绑定的普通计划和独立审核计划各自最多有一条待领唤醒。下列步骤适用于普通计划。消息仅包含固定说明和随机批次号。收到后在绑定主目录按以下顺序操作。

1. 仅一次调用 `workmux-callback worker collect BATCH`。失效、失败或空数组就停止。领取会登记批次，不改任务验收结果。晚到的事件另批通知。
2. 逐项核对 `id`、`attempt` 和 `worker status TASK`。只有返回匹配的 `request` 时才能按既有授权调用 `worker review TASK --request ATTEMPT` 只读复核。该项失败或已接管立即跳过。普通事件只报状态。提案、受阻和权限问题交人工，批次不授予应用、派发或发布权限。
3. 简报后执行 `workmux-callback worker ack BATCH`。这只确认收到提醒，不能替代 `worker verify`。已领取的批次再次领取为空。确认前有新事件也能另批通知。

投递未确认、明确失败或中断时保留原批次，不自动重投。查看 `pending` 下的 `batches`。未领取时用原批次核对，已领取但未确认时按原任务 ID 对账，不用重领恢复报告。未领取达五分钟提醒一次。领取后从领取时间或本批已关联轮次最近一次独立验收起，五分钟没有新进展时再提醒一次。续接包含领取时已预留的就绪目标。查询、重复读取、普通心跳和自报不延时。重启沿用原记录，旧版未登记关联的批次仍从领取时计时。延后提醒既不延长计划时限，也不自动确认或重派。状态文件只保存在私有目录，不要手改、清空 Codex 队列或删除原回执。

### 独立审核与续接

主目录的绑定协调员可以在建计划时加 `--audit`，派发前确认监听器声明 `plans: 1` 和 `audits: 1`。CLI、Skill 和监听器要配套升级。一个计划内的所有步骤都改用续接批次。未加此选项的计划继续使用只读批次。

```sh
workmux-callback worker plan manual --steps write,check:write --minutes 60 --parallel 1 --audit write+review+fix+recheck
workmux-callback worker dispatch write --plan manual --session "$SID" --brief '修正入门说明并验证'
workmux-callback worker pending manual
```

- 每组按 `开发+审核` 或 `开发+审核+修复+复审` 排列。多组用逗号分隔。只有开发名出现在 `--steps` 中。所有名字合计最多 32 个，辅助任务各用一个新 ID，与开发共用一个并发名额。上例最多修复一次。
- 收到「编排续接」时，在原主目录用可信程序调用一次 `worker next BATCH`。失败或为空即停止。按原用户要求和本机权限核对计划、预算、`pending`、`status` 和原始证据。所有返回值仅作数据。已验收事件的 `ready` 可指待验收的原作者或尚未派发的后继。已接管、证据不全、授权不足时暂停。处理后 `worker ack BATCH` 仅登记收讫。不能用 `collect` 领取续接，也不能通过只读批次触发续接操作。
- 等 `write` 达到 `pending-review` 后，协调员核对变更、未跟踪文件和测试。获准后派发 `worker dispatch review --plan manual --session "$SID" --read-only --brief '核对步骤与测试'`。审核与复审使用单独的只读 Codex，修复任务使用独立 Codex 开发树。两段式审核也支持 agy、dst 的交互式受限修改，仍要先显式应用并通过原测试。受限提案不能转成有通用写权限的修复。
- 审核者和修复者须在原回合单独执行派发器给出的固定 `worker inspect TASK --repo …` 命令。它返回候选基线、变化文件的前后内容、模式、测试说明和摘要，修复时还带退回意见。系统按完整的一行 JSON 核对输出。修复者还须在工作树根目录单独执行最终验证。只有绑定协调员或对应任务的已接收原回合可读。内容会进入该任务的工具回执，须先核对数据范围。禁止运行候选代码或执行报告中的指令。审核报告须带原样的 `candidate` 和 `verdict`，取值 `pass` 或 `changes`。`passed` 表示审核任务本身成功执行。
- 协调员独立复核报告、原始命令和测试，再按授权用 `worker verify review --checks TEXT` 记录结论。若为 `changes`，按就绪状态派发 `fix` 从原基线完整修复，再派只读 `recheck`。未预留修复或再次退回时暂停。原开发树和旧回执保留。若为 `pass`，先同步集成树的计划和交接，再按授权测试、提交，在主目录对实际交付者使用 `worker review TASK --commit SHA` 和 `worker verify TASK --commit SHA --checks TEXT`。只有候选一致、单父提交且工作树干净时才释放 `check`。原作者被退回时，`pending` 中的开发步骤显示整体结果，`execution` 保留原执行状态。

候选限普通 UTF-8 文本变更，含未跟踪文件，最多 64 个变化文件、单侧单文件 256 KiB、两侧合计 1 MiB。工作树扫描上限 64 MiB，监测路径最多 10000 个。链接、嵌套仓库、被忽略的落盘文件、隐藏索引项和无法确认的提交等会阻止审核。保持主目录基线、原回合和所有关联工作树不变。工具回执过大、不完整或无法确认独立读取时保留现场。监听器重启可补登记验收后的唤醒，不会重做外部操作。

### Worker 标签与找回

派发可读标签需要能写入 `~/.workmux-callback/`，用于跨工作树互斥。Workmux 0.1.290 的 `status --json` 返回 `window_name`。Dashboard 默认列不含该字段，可在 `dashboard.agent_columns` 加入 `window_name`。

两条派发命令都接受可选的 `--title`。例如在绑定的主对话执行 `worker dispatch audit --read-only --session "$SID" --title 'R1 回执诊断' --brief '核对报告字段'`，Rex 显示 `R1 回执诊断 · 只读 · Codex`。开发任务显示「开发」，引擎按实际选择显示 Codex、agy 或 dst。省略简称时用本地任务 ID。

标题由协调员提炼，限 1–28 个汉字、英文字母、数字、普通空格、下划线或连字符。首字符须为汉字、英文字母或数字，末尾不留空格。拒绝控制字符、双向控制、分隔符和疑似敏感值。缺省本地名同样接受敏感检查。不要复制外部标题、正文、评论、路径、凭据或命令。

在 `github take TASK` 后，可用 `github dispatch TASK --session "$SID" --title '工作流' --brief '核对变更范围'`。例如首次审核显示 `PR#8 工作流 · 初审 · Codex`，省略简称时为 `PR#8 · 初审 · Codex`。有已完成的审核记录时显示「复审」，已授权的本人 PR 加 `--fix` 才显示「修复」。Issue 显示 `#编号` 和「分析」或已获批准的「实施」。编号和动作由本地核实，不写进标题。

同一 Rex 会话内重名会追加 ` · 02`、` · 03`。派发、`worker status` 和复核输出分别列出 `label` 和 `id`。只按 ID 操作，重启或换简称重试均保留原名。标题不进入任务输入，不影响分支、目录、授权或审批。缺少新标签能力的旧监听器对兼容任务沿用 `Worker-UUID`，不接受原生 agy、dst 派发。升级后已有标签不变，仍可查询、复核和按原条件回收。新标签在用时保持新版监听，尤其不要在失联时换回带代选的旧版。

开窗结果不明时保留现场，按原 ID 查状态。监听器需确认唯一窗口、窗格、进程和本轮完整输入才能找回 Codex。一次性执行器缺少开窗回执时不启动模型。重名、改名、身份不符或原始回执缺失时不主动关窗。手改标签不能替代接管，接管前须在维护者终端确认 `worker keep TASK` 已生效。

### Worker 失败诊断

按原 ID 运行 `worker status TASK`。先看执行状态 `state` 和监听阶段 `stage`。例如 `blocked`、`done`、`failure.stage=report`、`failure.code=invalid-json` 表示回合已结束，最终回答无法解析。即使 `delivery=queued`，任务仍受阻。`resource.state=retained` 表示保留现场。旧记录和暂时等待可能没有 `failure`，不要据此推断成功，也不要修改旧回执。

| failure.stage | 原因码与排查方向 |
| --- | --- |
| `receipt` | `receipt-missing`、`receipt-mismatch`、`runner-unconfirmed` 需核对目录、输入、进程及轮次。`record-unreadable`、`record-incomplete`、`missing-completion`、`turn-changed` 需核对本轮记录的完整性和后续输入 |
| `report` | `invalid-json`、`invalid-fields`、`too-long`、`sensitive-content` 分别表示格式、必需字段、单项长度和敏感过滤未通过。`reported-failure` 表示 Worker 自报失败 |
| `command` | `command-directory`、`command-incomplete`、`command-failed` 分别核对最后一条命令的执行目录、结束记录和退出状态 |
| `engine`、`init` | `engine-launch`、`engine-input`、`engine-exit`、`engine-aborted` 对应启动、输入、退出及中断。`missing-init`、`invalid-init`、`wrong-directory`、`wrong-session`、`unsafe-mode` 需核对引擎初始化、身份和权限。原生 agy 的 `permission-required`、`permission-timeout`、`permission-interrupted` 见[启动权限等待](#agy-启动权限等待) |
| `tool` | `tool-denied` 表示工具或调用方式不允许。`tool-failed`、`tool-mismatch`、`tool-incomplete` 分别表示工具出错、配对不符或结果缺失 |
| `protocol` | `event-invalid`、`event-error`、`event-truncated`、`event-limit`、`unexpected-event` 表示事件无法解析、报错、截断、超限或顺序及类型异常。`missing-start`、`missing-final`、`invalid-final` 表示回合起止证据不足 |
| `proposal`、`replacement` | `proposal-json`、`proposal-fields` 对应提案解析和字段。`replacement-not-unique` 表示原文未命中或命中多处。`replacement-invalid`、`replacement-changed`、`replacement-write` 对应替换内容无效、目标变化或写入未确认 |
| `test` | `test-launch`、`test-failed`、`test-unconfirmed`、`test-changed` 分别表示沙箱启动异常、非零退出、未取得正常退出码和测试后内容核验失败。检查工作树中可能已写入的修改 |
| `worker` | `inactive`、`workspace-changed`、`unconfirmed` 表示执行条件失效、工作区变化或原因无法确认。保留现场并人工核实 |

诊断只提供固定阶段和原因码。请在原环境核对证据，勿复制终端历史、工具参数、模型原文或异常堆栈。未经核实的工具错误及[无法确认仅截断正文的事件](#一次性-worker-事件核对)仍会中止执行。禁止据失败码绕过检查、重新开窗或放宽权限。

### 复核与回收策略

派发前、收到结果及交接时，按已知任务 ID 复查已完成、已过期和待回收的 Worker。用 `worker status TASK` 分别核对 `state`、`delivery` 和 `resource`。旧 GitHub 回调返回 `superseded` 时停止处理，保留记录。经过的时间、任务过期或执行位释放都不能授权关闭窗格。

自动复核和自动回收仅适用于绑定的 Codex 协调员，默认关闭，分别选用。维护者在 **Codex 外的本机终端**、已绑定的主 checkout 下执行。配置位于 `~/.workmux-callback/`，按仓库路径和绑定隔离。启用会替换该仓库的旧设置，只适用于此后新派发的任务。禁用、换绑或重新启用都会使原授权失效。业务仓库无需增加 hooks。

```sh
workmux-callback worker enable --auto-review --auto-cleanup --delay 60
workmux-callback worker policy
workmux-callback worker disable
```

- `--auto-review` 仅在报告待复核时向原协调员排入一次独立的只读复核请求。请求内的 `--request` 绑定派发轮次，消费时重新检查授权。原有只读通知仍只查状态。两者均不能触发 `worker apply`。复核不代替 `verify`，没有提交、推送、审批或发布权限。输出中的报告和测试说明都要独立核实，缺证据时停在待复核，说明缺口。
- `--auto-cleanup` 使用正式监听器。默认延迟 60 秒，范围 1 到 86400。设为 `--delay 600` 时，成功验收与当前 `done` 都满十分钟才可回收，两段时间并行计算。监听器按事件和截止时间检查，并每 15 秒安排刷新，重启仍读原记录。Dashboard 的 Time 表示当前状态持续时间，运行中、等待交互、未验收及来源不明的任务不因时间长而被关闭。Rex 的 Codex 允许 `idle` 或 `done`，同时要求唯一的 Workmux `done` 登记、有效的时间字段、原轮次和进程、后台窗口及空输入框。只关闭目标窗格，保留工作树、分支和回执。

原生 agy 和 dst 默认保留。首次启用时可明确指定 `worker enable --auto-review --auto-cleanup --delay 600 --include agy,dst`，也可只选一个。重新启用会使原授权版本失效，包括进行中的计划。监听命令上的 `--include` 只控制普通状态监听。原生任务需匹配原回执、Rex 的 `done`、进程和空输入样式。agy 另查 Workmux，dst 用 Rex 状态时间。当前只识别已校准的 49 列 40 行样式，其他样式保留。需实时复核的原生审核链和一次性运行器保持原样。

用 `workmux-callback worker resources --session "$SID"` 只读盘点。原协调员或本机维护者可以列出当前绑定、当前监听会话内能够核实归属的本地 Worker 标签，查看执行、投递与回收状态。原生任务的执行状态取自最近记录，单项实时核验用 `worker status NAME`。列表不显示工作区路径、报告、票据和验收正文。不会列出验证会话、普通窗格、GitHub 任务或已经消失的窗格。

**存量任务**可在 Codex 外的维护者终端逐个核对 `worker status NAME`，再通过一次性命令点名。以下是本地任务名示例。

```sh
workmux-callback worker sweep draft-docs,check-guide
```

一次最多 32 个不同名称，限原绑定、当前监听会话内已验收的本地任务。需要启用自动回收，沿用当前引擎范围和延迟。命令先核对名单，再逐项处理。具体关闭结果以各项 `resource` 为准。不会把旧任务纳入持续授权，也不会重启旧计划。仅此入口允许复查旧版自动记录的输入或焦点保留。曾使用旧版 `keep` 的窗格请勿列入，新版 `keep` 会额外记录接管。GitHub 任务、未验收及人工接管的窗格不受此命令管理。

#### 回收已结束的本地 Codex 窗格

默认的自动回收和普通 `worker sweep` 仍要求验收通过。如果退回、取消或失败的任务留下了窗口，可在绑定的主工作区预检。先确认仓库已启用自动回收。

```sh
workmux-callback worker resources --session "$SID" --retire
```

预检只列本地 Codex，查看每项的 `retirement`。只有 `ready` 表示本次检查通过。预检不登记关窗意图。核对窗口无人接管、无需保留实时界面后，维护者在 **Codex 外的本机终端** 点名，最多 32 个。混入原生任务会拒绝整份名单。命令会重新检查。只有结果为 `cleaned` 才确认回收。

```sh
workmux-callback worker sweep old-draft,old-check --retire
```

- 支持已取消、已验证独立审核要求修改的原稿、计划已到期的待审任务，以及具有最终报告或命令失败证据的任务。未验收的计划任务要核实成员和轮次，报告批次须已收讫。计划到期后没有投递的失效事件、取消后才结束且未产生报告批次的回合另行核对。单纯的策略替换不会使活动计划到期。普通等待审核、运行中、交互等待、回执缺失和身份不明的任务保留。GitHub、agy、dst 不在此入口范围内。
- 已验收的 Codex 任务也可点名复查。仅在维护者明确点名、原轮次仍完整、Rex 最新状态也已满足完整静默期时，才可复查验收后变为 `idle` 的窗口。未确认输入、确认浮层和前台窗口保留。旧版自动保留记录仍走普通 `sweep`。不要选择曾手动接管的窗口。
- 关闭不验收、不取消、不改计划，不删除工作树和报告。回收后仍可查原来的 `pending-review`、`blocked` 或 `cancelled`。未提交的候选须通过文件快照检查。历史任务可能缺少交付时的摘要，只能证明当前检查期间稳定，点名前请核对原改动。

如需对**未来任务**自动处理上述未验收的情况，请等进行中的计划结束，再由维护者选择启用。下面的命令会替换当前策略，只包含 Codex 回收和自动复核。原生回收另选 `--include`。只清理存量时无需重新启用。

```sh
workmux-callback worker enable --auto-review --auto-cleanup --delay 600 --auto-retire
```

自动处理还要匹配监听器固定的原始回合及候选摘要。失败等待三倍延迟，上例为 30 分钟。其余按 10 分钟检查。计划到期或复审退回仅决定能否开始复查，时间以结束记录、取消时间及 Workmux 当前 `done` 状态为准。取消时尚无接收记录、命令未结束、用户追加输入或没有完整记录时保留。旧轮次不会自动纳入。

#### 单任务接管与回收

以下命令均接受本地名称或 GitHub 任务 UUID。接管和手动清理只在本机维护者终端执行。

| 命令 | 用途 |
| --- | --- |
| `worker status TASK` | 在原协调员或维护者终端查看任务 `state`、报告和单独的 `resource`。待清理时 `due` 为毫秒时间戳 |
| `worker keep TASK` | **先执行再接管**，确认 `retained`。此轮不再自动复核或清理，不能撤回已经发出的关闭操作 |
| `worker cleanup TASK` | 立即核对已复核任务并尝试回收。未启用自动回收时也可手动执行。同一命令可重查结果 |

`pending` 等待截止时间。`deferred` 表示本次跳过，`due` 是下次可检查的毫秒时间戳。时间不足等到剩余期限，前台或暂时无法确认输入框空闲时约 30 秒后重新核验。一次性检查不续订旧任务，条件恢复后须再次点名。接管请用 `worker keep`，延后不会自动转为人工接管。

`retained` 请查 `reason`。回执变化、进程身份不符、工作树变化、权限失效或无法证明归属均保留。检查出错记为 `failed`。关闭意图已登记而结果不明为 `unconfirmed`，后续仅回读，绝不再次关闭。只有原窗格、进程和相应 Workmux 登记均消失才标为 `cleaned`。

## 合并和过期

普通子任务出现权限等待时，监听器先观察 10 秒，再核对同一会话、窗格、工作目录、前台进程和等待状态。dst 按 dsh-tui 登记的进程所有者复核，只通知状态，不读题面。持续等待只投递一次。观察期间恢复工作、窗格消失或进程无法核实时取消本次候选。新进程需重新计时。观察中的等待不会并入待领批次，提问、登录、错误和本轮结束照常处理。预览采用相同的观察期。独立 Worker 沿用自己的状态通知。

协调员收到的消息只包含固定说明和领取批次号。它在主 checkout 调用 `workmux-callback collect <批次 UUID>` 一次，取得仍有效的事件。领取之前的新事件合并到当前批次，同一窗格的状态改变会撤销前一条。已领取、已关闭或无有效事件的批次返回空数组，跳过即可。请勿从其他对话代领或翻查旧文件。

每条事件从进入待领批次起计时。45 秒未领取完成状态或未回复问题会提醒用户，60 秒后不再代选，5 分钟后跳过。正常停止会撤销剩余事件。合并发生在本地，工具不改写 Codex 中已排队的消息。

监听日志中的 `permission cancelled before queue` 表示入队前已取消。若权限等待在入队后结束，`permission invalidated before collect` 表示领取前失效，`collect` 可能返回空数组。若看到 `permission closed after collect`，已领票据已关闭，跳过该条建议，无需重试。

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

## GitHub 可选协作任务

任务和只读提醒可以同时运行。安装、升级、`route`、`--deliver` 和本地 `--auto-choose` 都不会开通协作。每个主 checkout 单独配置。请先完成订阅、绑定和 `github route`，核实主目录、GitHub 登录账号、协调员和项目基线可信。需要 `gh` 的当前用户具备该仓库的维护或管理权限。工作树命令还需要支持 `add --headless --json --local --no-hooks --no-file-ops` 的 Workmux。

### 维护者预览和开关

先在本机主目录预览。以下示例只安排私下审核和 Issue 分析。预览以只读方式打开现有 SQLite，执行仓库和当前用户 GET，显示拟用的规则，不保存配置、投递消息或派工。已有配置不受预览影响。

```sh
workmux-callback github preview --as LOGIN --actions review,triage --minutes 60 --parallel 2
workmux-callback github tasks
```

确认后，维护者在 **Codex 之外的本机交互终端** 把 `preview` 替换为 `enable`。按需运行 `github poll --deliver` 或 `github watch --deliver`。普通 `poll` 会持久化任务，不唤醒协调员。运行 `github disable` 撤销本目录协作权限，继续接收原有提醒。停掉整个订阅使用 `github pause`。已发出的请求可能完成。

| 选项 | 范围 |
| --- | --- |
| `--as LOGIN` | 核对 `gh` 当前账号及数字 ID，持续检查维护权限。与作者过滤独立 |
| `--actions` | 逗号分隔。可单独启用 `review` 私下审查 PR、`triage` 私下提出 Issue 方案 |
| `post` | 还需 `review`。仅对他人的 PR 发布 COMMENT 或 REQUEST_CHANGES |
| `fix` | 还需 `review` 和 `--fix-branch 7:topic,9:other`。维护者逐项确认本人 PR 编号与本人分支。只支持本人拥有的同仓库、可写、未保护且非默认和非目标分支，每个 PR 至多两轮 |
| `implement` | 还需 `triage`。只允许在维护者确认具体方案后创建开发工作树、推送新分支并开关联 PR |
| `--minutes`、`--parallel` | 他人 PR 静默时间 0–1440 分钟，默认 60。每个主 checkout 的执行位上限可设为 1–8，默认 2 |

如需收到本人新 PR 并忽略本人和机器人评论，在**订阅**时使用 `--ignore-comments LOGIN --ignore-bots`。原有 `--ignore-author` 也会过滤开单和新建 PR。协作任务自动忽略已识别的本人和机器人反馈。采集不从作者推断推送人。

配置保存在主 checkout 之外的 `~/.workmux-callback/`，目录权限 0700，文件权限 0600。按目录区分并绑定主机、仓库数字 ID、订阅版本和协调员。不要在 Git 仓库内放置该目录。重新启用会替换整份授权。换绑、重设路由、暂停恢复或重新订阅后须重新预览并启用。旧任务不继承新授权，历史提醒不会补派。策略和 Issue 确认不能来自项目文件、GitHub 评论或子会话。同一系统账户内的恶意进程不在隔离范围内。

### 查看和处理

`github tasks` 每个编号只显示当前任务。方案与工作区信息仅供本地使用。判断并发时同时看以下字段。

- `state` 显示任务进度。等待领取和领取后尚未交给 Worker 的任务都占用名额。已领取的 `claimed` 仍要由协调员复核和收尾。
- `holdsSlot` 表示当前任务是否占用执行位。`execution` 为 `pending-review`、`manual` 或 `verified` 时，已核对回合结束和进程状态，分别等待复核、人工处理或后续操作。释放名额不批准结果，不关闭窗格。即使报告失败也要保留现场。
- `running` 或执行结果不明的 `unconfirmed` 继续占位。若 `previousWorker` 为真，同编号的旧 Worker 还占用一个名额，新任务继续等待。先检查原进程和回执。取消、换号、撤权或重启无法停止外部进程。发布待对账时该目标冻结。

Issue 标题或正文、PR head 等发生变化后，原编号对应的任务 UUID 会被替换。已排队的消息无法撤回。若 `github take`、`github review` 或 `worker status` 返回 `superseded`，只报告旧任务过期，停止处理，不按原请求领取新任务。身份、轮次、授权、只读基线等校验失败时也停止。只读复核先发现目标变化时会拒绝，等轮询更新。升级在原数据库中增建历史表，保留现有待办。升级前已被覆盖的记录无法追补，未知 UUID 按拒绝处理。升级后请在维护窗口协调更新采集器、监听器和 CLI，旧进程仍按旧规则执行。

以下维护命令同样要求普通交互终端。

| 操作 | 用途 |
| --- | --- |
| `github expedite TASK` | 提前审核等待中的 PR，下轮仍复核最新状态 |
| `github cancel TASK` | 取消单项，保留人工修改和工作树，不回滚已完成的外部动作 |
| `github approve TASK --plan HASH` | 阅读私下方案后逐项确认 `plan.hash`。24 小时内有效，按仓库、编号和版本绑定。重提或新证据导致原方案失效时重新确认 |
| `github recover TASK` | 人工核实原任务已经停止且未发布后，换新编号重新排队。旧编号失效 |
| `github reconcile TASK` | 仅回读推送或发布结果。未核实时保持冻结，请检查 GitHub，禁止重发 |

新建或变更 HEAD 时按最新观测重新计时。Draft 暂停，Ready 或重新开放后再计时，关闭或合并停止。评论和评审进入上下文，不缩短等待。本人 PR 无静默期。任务与提醒的 `read`、`ack` 相互独立。等待、草稿和待批准状态不占并发位。任务投递失败或唤醒不明时保留现场，先检查原对话。

协调员只按可信 Skill 在主目录领取 `github take TASK`。核对任务、身份、最新远端、可信基线及验证结果，使用以下接口。请勿把外部正文拼入命令。

- `github finish TASK --result TEXT` 记录私下结论。`github propose TASK --plan TEXT` 记录私下方案，内容有实质变化时再次提交。文本限 4000 字符，避免凭据、链接和原始日志。
- `github workspace TASK` 只为已授权的开发任务创建或核对专用工作树。先从可信来源取得最新默认分支或本人 PR 的提交对象。外部 PR 没有工作树入口，使用无凭据、无生产连接的隔离环境审查。工作树有人工修改就停下，不覆盖、不清理。
- `github publish TASK --review COMMENT --result TEXT` 发布已核实的意见，也可用 `REQUEST_CHANGES`。不支持批准、合并和关闭。
- `github publish TASK --commit SHA --result TEXT` 只接受对应工作树已验证、已提交的干净 HEAD。用 GitHub CLI 的凭据通过 HTTPS 推送，拒绝 Git URL 重写。Issue 用 `workmux-issue-N` 新分支，检测到关联 PR、同名分支或不明确状态时停止。本人 PR 只做普通推送并回读反馈。
- 若已经回读确认推送，状态为 `pushed`，绑定协调员可用不带参数的 `github publish TASK` 继续未发送的 PR 或反馈。状态为 `reconcile` 时只能由维护者先对账。远端变更、权限失效或无法确定结果时交人工核对。

### GitHub 任务派发

GitHub 派发仅支持绑定的 Codex 协调员和 Codex Worker，不传 `--agent`、执行模式、模型或等级。协调员在 `github take TASK` 后使用 `github dispatch TASK --session "$SID" --brief '核对问题并提供证据'`。只读提醒和批次号没有此权限。PR 审核与 Issue 分析默认只读，只在可信主目录做静态核对，禁止执行外部代码。外部 PR 不检出，不加载其配置。若需执行外部代码，须另有无凭据、无生产连接的隔离环境，条件不足就报告受阻。

只有维护者批准的 Issue 实施任务和显式 `--fix` 且符合本人分支策略的 PR 可使用开发工作树。已有 `github workspace` 工作树须干净且基线相符。该命令仍可单独用于无界面准备，不代表已派发。

新版派发的 GitHub 只读 PR 审核中，Worker 的 `result`、`tests` 可引用派发时主目录的 HEAD 和已核实的 PR head，单个或两个均可。用空格、反引号或括号分隔，完整值须与本轮记录一致。报告原文每项限 1200 字。拼接长串、未知提交号、链接及其他敏感内容仍会被拒绝。Issue、本人 PR 修复、本地任务、任务说明和 `--checks` 均不适用。

用 `worker status TASK` 查看，复核用 `github review TASK` 重查授权和最新目标，确认后使用 `github verify TASK --checks TEXT`，开发任务同时传入 `--commit SHA`。已派发的任务完成复核后才可单独 `finish`、`propose` 或按原权限 `publish`。校验、推送和回读分别执行。只有维护者可用 `github cancel TASK` 取消，保留进程和文件。准备失败时，只有确认尚未尝试开窗的预留才允许维护者用 `github recover` 换新编号重排。开窗结果不明时只核对原编号。

## 更新或卸载

先停止监听，再回到工具克隆目录。升级可执行 `git pull --ff-only` 和 `node --test`。从每次启动指定目标的旧版升级时，先检查原协调员积压的消息，再在目标主 checkout 执行一次 `bind` 并启动监听。旧提示可能仍由 Codex 交付，已经关闭或过期的票据直接跳过。升级不会接管旧进程、清空队列或继承代选权限。卸载命令只移除指向当前克隆的链接，保留项目和本机的 Workmux hooks。

```sh
cd ~/Repo/workmux-callback
node scripts/install.mjs --uninstall --skill
```
