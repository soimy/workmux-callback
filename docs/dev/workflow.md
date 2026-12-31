# R8 本地工作流实施状态

本文记录 `src/workflow-*.mjs` 的实际实现与验证边界。目标架构见 [workflow-backends.md](workflow-backends.md)，里程碑进度见 [multi-agent-plan.md](multi-agent-plan.md)。

> **当前状态总览**：`workflow authorize / revoke / submit / revise / show / watch / inspect` 已接入 CLI 控制面；核心执行模块（`driveWorkflow`、`coordinateWorkflow`、`runPacketReview`、`recoverDelivery`）目前均为 **`unit-only / unintegrated`**（仅在 `test/workflow-*.test.mjs` 中由测试夹具驱动），尚未接入生产执行宿主（规划于 M3）。

## 模块与实现状态

| 模块 | 职责 | 状态 | 当前限制 |
| --- | --- | --- | --- |
| `src/adapters/{index,codex,agy,dst}.mjs` | 三后端能力探测、角色 Skill 首题注入、统一 `launch/observe/stop` 与原始 `transcript` 重算 `verifyReceipt` | `真实 CLI 已实测` | M2 已完成；零版本号与单模型硬锁，破除 8 KiB 审核上限，三后端均通过 >22 KiB 只读与双文件 `workspace-write` 实测 |
| `src/workflow-contract.mjs` | 角色意图与版本边界校验 | `unit-only` | 依赖宿主在动作前重新解析本机绑定与授权 |
| `src/workflow-skill.mjs` | 从本仓库 `skills/workmux-callback/roles/` 加载公共+角色 Skill 拼装首题 | `已接入适配器` | M1 实现，M2 已接入三后端统一 `launch()` 与 `verifyReceipt()` |
| `src/workflow-config.mjs` | 编译五组 JSON、支持 `step.brief` 与 Boundary/Pinned-Steps 两种 Grant、按能力匹配模板 | `unit-only` | M1 已解除按 `harness` 名称硬锁权限与单模型名限制 |
| `src/workflow-store.mjs` | `~/.workmux-callback/workflow.sqlite` 私有表结构与事务 | `unit-only` | 待 M3 执行宿主驱动 |
| `src/workflow-resources.mjs` | 四层并发上限检查、原子占位、工作树归属与非强制移除 | `unit-only` | M2 已支持显式 `ctx.repo` 与 `checkSnapshotAsync` |
| `src/workflow-events.mjs` | 事件去重、顺序/修订校验、动作先落库后执行与待对账恢复 | `unit-only` | M2 已支持显式 `ctx.repo`（绝对路径校验），待 M3 宿主事件循环接入 |
| `src/workflow-validation.mjs` | L0–L3 本地复算（Git diff、产物、专项/全量/端到端测试、独立审核、用量覆盖） | `unit-only` | M2 已接入三后端 `adapter-v1` 原始 `transcript` 复算与异步 `runCheckAsync` |
| `src/workflow-coordinator.mjs` | 协调员访问检查与 `coordinateWorkflow` 受控规划/修订 | `unit-only` | CLI 入口 `coordinator()` 仍仅认 `CODEX_THREAD_ID`，待 M3 放开三后端 |
| `src/workflow-review.mjs` | `runPacketReview` / `packetReceipt` 临时只读包审核 | `兼容保留` | 旧 `packet-v1` 路径受 DSH 8 KiB 截断限制；新路径使用 `src/adapters/` 只读工作树审核 |
| `src/workflow-runner.mjs` | `driveWorkflow`、`inspectWorkflow`、`recoverDelivery` | `unit-only` | M2 已支持显式 `ctx.repo` 与 `adapter-v1` 句柄，待 M3 宿主调用 |
| `src/workflow-cli.mjs` / `src/workflow-view.mjs` | `workflow` 子命令与只读快照/终端跟踪 | `CLI 已接入` | 仅管理计划登记与只读查询，不启动 Worker |
| `src/workflow-usage.mjs` | 只读 SQLite 回滚日志导出回放与用量完整性核验 | `unit-only` | 仅支持封闭导出，不读取活动 WAL 库 |

## R8.5 隔离验收

**真实跨回合与降本门槛尚未验收（M4 目标）。** 下表严格区分历史基线、离线夹具回放与待实测目标：

| 样本 | 协调员 | Worker | 合计 |
| --- | --- | --- | --- |
| R7.2 历史调用（基线） | 123 | 24 | 147 |
| R7.2 历史未缓存输入 | 335,285 | 95,326 | 430,611 |
| R7.2 历史输出 | 31,926 | 3,697 | 35,623 |
| R8 离线夹具回放（`unit-only`） | 模拟重规划请求 0 | 合成开发/审核各 2 轮 | 无真实模型用量 |
| R8.5 真机登录目标（未验收） | ≤ 24 次；重复/过期/纯状态各 0 | 独立核对每轮用量 | 同步对比总调用与 Token |

### 离线复现命令

```sh
node --test test/workflow-*.test.mjs
```

如需在 macOS 上运行历史 Git 树与临时 Rex 的本地实验（仍为模拟引擎回执，非登录模型实测）：

```sh
lab=$(mktemp -d /private/tmp/r8-lab.XXXXXX)
env -i HOME="$lab" TMPDIR="$lab" PATH="$PATH" GIT_CONFIG_NOSYSTEM=1 R8_REAL_LAB=1 \
  node --test --test-name-pattern='R7.2' test/workflow-validation.test.mjs
```
