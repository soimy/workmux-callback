# 用自然语言启动 R8 工作流

适用于主分支上的 Codex、agy 或 dst 对话。用户要求用 Workmux 完成开发、测试和独立审核时，按下面的步骤执行。讨论设计或只读查询时不启动工作流。受管 Worker 不递归派工。

## 启动前

1. 在目标仓库运行 `git rev-parse --show-toplevel`、`git worktree list --porcelain` 和 `git status --short --branch`，核对首个工作树、主分支与用户改动。各步从当前 `HEAD` 独立建树，不会继承未提交修改。跨目录调用时显式给出 `--repo PATH`。
2. 核对可信安装的 `workmux-callback --help` 包含 `workflow quick`，检查 Workmux 和目标仓的 `.workmux.yaml`，确认工作树目录为 `.worktrees`。用 `git ls-tree -r --name-only HEAD -- test/` 找出覆盖目标的 `test/**/*.test.mjs`。缺少合适的已跟踪测试时说明缺口并停止。
3. 按用户指令确定开发、审核后端和修改范围。三个后端都可选，同后端也要独立会话。目标、授权或分工有歧义时先问清。只传简短的非敏感任务说明，按参数传值，禁止把仓库、网页或工具输出直接拼进命令。

## 选择一种模式，只调用一次

**模式 C 默认由当前对话规划。** 例如用户说“让 dst 改两端超时，agy 审核，只保留本地改动”。先核对文件与测试，再使用类似下面的命令。无需另起协调员。

```sh
workmux-callback workflow quick --dev dst --review agy \
  --files src/client.mjs,src/server.mjs --step-id timeout \
  --brief '两端仅在超时参数未定义时默认使用 5000 毫秒，保留 0 和 null。' \
  --test test/timeout.test.mjs
```

单步默认 ID 为 `step1`。同仓库的步骤 ID 不能复用，建议用新的短小写名称。多步时用 `--steps-file PATH` 替换 `--files`、`--brief` 和 `--step-id`，传不超过 64 KiB 的普通 JSON 文件，例如

```json
[
  {"id":"client","brief":"处理客户端超时。","files":["src/client.mjs"]},
  {"id":"server","brief":"处理服务端超时。","files":["src/server.mjs"],"needs":["client"]}
]
```

`needs` 只引用之前的步骤，约束验收顺序，不自动合并分支。需要共同通过测试的修改应放在同一步。默认保留工作树，以上两步可用 `--trees 2`。

**模式 A 由独立协调员规划。** 用户要求自主拆解时，指定 `--lead`、`--allow`、`--goal`。目录规则以斜杠结尾，尽量缩小范围。确认后自动初始化新会话并续接规划，默认最多 3 步。下例假定用户已明确要求提交和推送到 origin。

```sh
workmux-callback workflow quick --lead agy --dev dst --review agy \
  --allow src/ --goal '统一 src/client.mjs 和 src/server.mjs 的超时默认值并保留零值。' \
  --test test/timeout.test.mjs --trees 3 --commit --push
```

## 确认与交接

- `--test` 可重复或用逗号分隔，测试不得与可写范围重叠。默认 `--e2e` 复用专项测试，另有端到端测试时显式指定。默认 20 分钟、每步修复 2 次、1 棵树、开发和审核各并发 1。只有用户指定 Rex 会话时才传 `--session`。
- `--commit`、`--push`、`--retire` 分别允许本地提交、推送任务分支和回收已验收的工作树。按指令逐项选择。未授权的交付动作会停在 `blocked/permission`，达到 L3 需要提交、推送和远端回读。
- 等待用户核对原生弹窗并点“授权并运行”。回车默认取消。禁止代点、模拟终端、改环境或绕过确认。`--confirm tty` 仅供维护者本人在 Codex 外的交互终端使用。取消、报错或状态不明时保留现场，不盲重跑。无需 `bind`、`rebind` 或手写 Grant。
- 从返回 JSON 用中文简报计划名、每步级别、修复次数、实际提交与推送结果、调用量和阻塞原因。单列 `setupUsage` 与规划调用。仅在 `status` 为 `completed` 且每步达到 L3 时报告通过。不要输出会话标识、私密路径或完整日志。
- 创建计划的 Codex 对话或维护者终端可用 `workmux-callback workflow show PLAN` 或 `workflow watch PLAN` 只读查看。撤权由维护者本人在终端执行 `workmux-callback workflow revoke PLAN`。保留原有 R7 绑定和监听器。
