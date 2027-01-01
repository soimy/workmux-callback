# R8 本地工作流实施状态

本文记录 `src/workflow-*.mjs` 的实际实现与验证边界。目标架构见 [workflow-backends.md](workflow-backends.md)，里程碑进度见 [multi-agent-plan.md](multi-agent-plan.md)。

> **当前状态总览**：M3 已完成最小 R8 本地执行宿主 `src/workflow-host.mjs` 与 `workmux-callback workflow run` 生产入口，并经 `R8_REAL_E2E=1` 实测跑通无 Codex（`agy` 协调 + `workmux` 建树 + 隔离 `rex` 后台状态页 + `dsh` 双文件开发/退回原树修复 + 独立 `agy` 复审）L0–L3 闭环；27 组互换矩阵与 R8.5 关闭 persistent 真实降本验收待 M4 推进。

## 模块与实现状态

| 模块 | 职责 | 状态 | 当前限制 |
| --- | --- | --- | --- |
| `src/adapters/{index,codex,agy,dst}.mjs` | 三后端能力探测（15s 默认超时）、角色 Skill 首题注入、统一 `launch/observe/stop`（含 Codex `resume` 显式沙箱与 MCP/联网封禁）与原始 `transcript` 重算 `verifyReceipt` | `真实 CLI + E2E 已实测` | M2 完成，M3 补充 `--skip-git-repo-check` 探测、`resume` 显式 `-s/-C` 与 `ended` 进程关闭确认 |
| `src/workflow-host.mjs` | 最小 R8 本地执行宿主（`runWorkflow`）：串联协调员规划、Workmux 建树、Rex 显式会话后台状态页、私有证据库、只读 `reviewDir`、异步 Git 交付与名额收口 | `真实 E2E 已实测` | M3 新增；通过 `R8_REAL_LAB=1` 与 `R8_REAL_E2E=1` 实测；27 组轮换与 R8.5 降本待 M4 |
| `src/workflow-contract.mjs` | 角色意图与版本边界校验 | `已接入宿主` | 随 `workflow-host` 在动作边界复查绑定与授权 |
| `src/workflow-skill.mjs` | 从本仓库 `skills/workmux-callback/roles/` 加载公共+角色 Skill 拼装首题 | `已接入适配器与宿主` | M1 实现，M2/M3 已覆盖协调员、开发者、审核者三角色启动与 L0 核验 |
| `src/workflow-config.mjs` | 编译五组 JSON、支持 `step.brief` 与 Boundary/Pinned-Steps 两种 Grant、按能力匹配模板 | `已接入宿主` | M1 解除按 `harness` 名称硬锁权限与单模型名限制 |
| `src/workflow-store.mjs` | `~/.workmux-callback/workflow.sqlite` 私有表结构与事务 | `已接入宿主` | 由 `workflow-host` 驱动持久化与重启恢复 |
| `src/workflow-resources.mjs` | 四层并发上限检查、原子占位、工作树归属、确定失败释放与非强制移除 | `已接入宿主` | M3 补充 `closeFailedJob`（启动/退出/快照失败释放执行位与窗口，保留工作树）与 `checkoutStamp` |
| `src/workflow-events.mjs` | 事件去重、顺序/修订校验、动作先落库后执行与待对账恢复 | `已接入宿主` | M2 支持显式 `ctx.repo`，M3 由 `workflow-host` 事件循环驱动 |
| `src/workflow-validation.mjs` | L0–L3 本地复算（Git diff、产物、专项/全量/端到端测试、绑定测试回执的审核包、独立审核、用量覆盖） | `已接入宿主` | M2 接入 `adapter-v1` 与 `runCheckAsync`，M3 将本地测试回执纳入 `reviewPacket` 摘要绑定 |
| `src/workflow-coordinator.mjs` | 三后端协调员访问检查与 `coordinateWorkflow` 受控规划/修订 | `已接入宿主` | M3 放开 agy/dst 绑定经维护者终端 `--thread` 访问，并保留 Codex 防伪造绑定 |
| `src/workflow-review.mjs` | `runPacketReview` / `packetReceipt` 临时只读包审核 | `兼容保留` | 旧 `packet-v1` 路径受 DSH 8 KiB 截断限制；新路径使用 `workflow-host` 只读 `reviewDir` + `src/adapters/` |
| `src/workflow-runner.mjs` | `driveWorkflow`、`inspectWorkflow`、`recoverDelivery` | `已接入宿主` | M3 新增 `asyncDelivery` 异步 Git 提交/推送与延迟 `viewer` 绑定 |
| `src/workflow-cli.mjs` / `src/workflow-view.mjs` | `workflow` 子命令（含 `run`、信号转发与只读快照/终端跟踪） | `CLI 已接入` | `workflow run` 须由维护者终端显式运行；`--commit`/`--push`/`--retire` 分别授权 |
| `src/workflow-usage.mjs` | 只读 SQLite 回滚日志导出回放与用量完整性核验 | `unit-only` | 仅支持封闭导出，不读取活动 WAL 库；M4 用于 R8.5 成本对账 |

## R8.5 隔离验收

**真实跨回合降本与 27 组矩阵尚未验收（M4 目标）。** 下表严格区分历史基线、离线夹具回放、M3 无 Codex 单场景 E2E 与 M4 待实测目标：

| 样本 | 协调员 | Worker | 合计 |
| --- | --- | --- | --- |
| R7.2 历史调用（基线） | 123 | 24 | 147 |
| R7.2 历史未缓存输入 | 335,285 | 95,326 | 430,611 |
| R7.2 历史输出 | 31,926 | 3,697 | 35,623 |
| R8 离线夹具回放（`unit-only`） | 模拟重规划请求 0 | 合成开发/审核各 2 轮 | 无真实模型用量 |
| M3 无 Codex 实机单步 E2E（`R8_REAL_E2E=1`） | 真实 `agy` 1 次（`wakes=0`） | 真实 `dsh` 开发+修复 2 轮 + 真实 `agy` 审/复审 2 轮 | 已跑通 L3 + Workmux + 隔离 Rex |
| R8.5 真机登录降本与 27 组矩阵（未验收，M4） | ≤ 24 次；重复/过期/纯状态各 0 | 独立核对每轮用量 | 同步对比总调用与 Token |

### 复现命令

离线全量工作流测试：

```sh
node --test test/workflow-*.test.mjs
```

隔离真 Rex 分屏保留与无 Codex 真实登录端到端验收（macOS，已登录 `agy` 与 `dsh`，全程不使用 `codex`）：

```sh
R8_REAL_LAB=1 R8_REAL_E2E=1 node --test --test-name-pattern='isolated Rex|real Codex-free E2E' test/workflow-host.test.mjs
```

如需运行历史 R7.2 Git 树与临时 Rex 的模拟回放（仍为模拟引擎回执，非登录模型实测）：

```sh
lab=$(mktemp -d /private/tmp/r8-lab.XXXXXX)
env -i HOME="$lab" TMPDIR="$lab" PATH="$PATH" GIT_CONFIG_NOSYSTEM=1 R8_REAL_LAB=1 \
  node --test --test-name-pattern='R7.2' test/workflow-validation.test.mjs
```
