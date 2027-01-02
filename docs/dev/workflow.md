# R8 本地工作流实施状态

本文记录 `src/workflow-*.mjs` 的实际实现与验证边界。目标架构见 [workflow-backends.md](workflow-backends.md)，里程碑进度见 [multi-agent-plan.md](multi-agent-plan.md)。

> **当前状态总览**：M1–M5.1 已全部收口。生产执行宿主 `src/workflow-host.mjs`（`workflow run`）与一键自然语言编排入口 `src/workflow-quick.mjs`（`workflow quick`：模式 C 当前对话直编 + 模式 A 自主 `--lead`，采用分级信任模型，本机/Rex/SSH 无弹窗直通，受管 Worker 凭 `WORKMUX_WORKER=1` 硬禁递归，GitHub 回调一律先出只读分析报告）均已实测通过；完成全 **27 组宿主隔离模拟**、**10 项运维韧性回归**、**核心 7 组真实登录 CLI 互换实测**与 **R8.5 真实双步降本验收**（主协调员调用 1 次 vs 基线 123 次，降幅 99.2%；总未缓存输入 78,020 vs 430,611，降幅 81.9%）。

## 模块与实现状态

| 模块 | 职责 | 状态 | 当前限制 |
| --- | --- | --- | --- |
| `src/adapters/{index,codex,agy,dst}.mjs` | 三后端能力探测（15s 默认超时）、角色 Skill 首题注入、统一 `launch/observe/stop`（含 Codex `--ignore-user-config --web-search disabled` 与 `resume` 显式沙箱）与原始 `transcript` 重算 `verifyReceipt` | `真实 CLI + 7 组矩阵已实测` | M2 完成，M3/M4 补齐 Codex 用户配置/MCP 隔离、`resume` 显式 `-s/-C` 与 `ended` 关闭确认 |
| `src/workflow-host.mjs` | 最小 R8 本地执行宿主（`runWorkflow`）：串联协调员规划、Workmux 建树、Rex 显式会话后台状态页、私有证据库、只读 `reviewDir`、异步 Git 交付与名额收口 | `真实 7 组矩阵 + R8.5 已实测` | M3 新增，M4 完成三后端中立审核首题修正、27 组隔离模拟、核心 7 组实测与 R8.5 降本对账 |
| `src/workflow-quick.mjs` | 一键自然语言编排入口（`workflow quick`）：模式 C 当前对话直编、模式 A 自主 `--lead`、分级信任（本机/Rex/SSH 无弹窗直通 + `WORKMUX_WORKER=1` 防递归 + `quick: true` 零干扰 R7） | `无弹窗真实 CLI 已实测` | M5/M5.1 完成；`R8_REAL_QUICK=1` 无弹窗真实 CLI 实测模式 C（150.8s，含退回修复，0 协调员调用）与模式 A（114.2s）均达 L3 |
| `src/workflow-contract.mjs` | 角色意图与版本边界校验 | `已接入宿主` | 随 `workflow-host` 在动作边界复查绑定与授权 |
| `src/workflow-skill.mjs` | 从本仓库 `skills/workmux-callback/roles/` 加载公共+角色 Skill 拼装首题 | `已接入适配器与宿主` | M1 实现，M2–M4 已在三后端三角色实机运行中全链路核验 |
| `src/workflow-config.mjs` | 编译五组 JSON、支持 `step.brief` 与 Boundary/Pinned-Steps 两种 Grant、按能力匹配模板 | `已接入宿主` | M1 解除按 `harness` 名称硬锁权限与单模型名限制 |
| `src/workflow-store.mjs` | `~/.workmux-callback/workflow.sqlite` 私有表结构与事务 | `已接入宿主` | 由 `workflow-host` 驱动持久化与重启恢复 |
| `src/workflow-resources.mjs` | 四层并发上限检查、原子占位、工作树归属、确定失败释放与非强制移除 | `已接入宿主` | M3 补充 `closeFailedJob` 与 `checkoutStamp`；M4 覆盖单窗单树排队与 3 类脏树回收保护 |
| `src/workflow-events.mjs` | 事件去重、顺序/修订校验、动作先落库后执行与待对账恢复 | `已接入宿主` | M2 支持显式 `ctx.repo`，M3/M4 完成 SIGTERM 与丢失回执重启对账验证 |
| `src/workflow-validation.mjs` | L0–L3 本地复算（Git diff、产物、专项/全量/端到端测试、绑定测试回执的审核包、独立审核、用量覆盖） | `已接入宿主` | M2 接入 `adapter-v1` 与 `runCheckAsync`，M3 将本地测试回执纳入 `reviewPacket` 摘要绑定 |
| `src/workflow-coordinator.mjs` | 三后端协调员访问检查与 `coordinateWorkflow` 受控规划/修订 | `已接入宿主` | M3 放开 agy/dst 绑定经维护者终端 `--thread` 访问，并保留 Codex 防伪造绑定 |
| `src/workflow-review.mjs` | `runPacketReview` / `packetReceipt` 临时只读包审核 | `兼容保留` | 旧 `packet-v1` 路径受 DSH 8 KiB 截断限制；新路径使用 `workflow-host` 只读 `reviewDir` + `src/adapters/` |
| `src/workflow-runner.mjs` | `driveWorkflow`、`inspectWorkflow`、`recoverDelivery` | `已接入宿主` | M3 新增 `asyncDelivery` 异步 Git 提交/推送与延迟 `viewer` 绑定 |
| `src/workflow-cli.mjs` / `src/workflow-view.mjs` | `workflow` 子命令（含 `run`、信号转发与只读快照/终端跟踪） | `CLI 已接入` | `workflow run` 须由维护者终端显式运行；`--commit`/`--push`/`--retire` 分别授权 |
| `src/workflow-usage.mjs` | 只读 SQLite 回滚日志导出回放与用量完整性核验 | `已接入宿主` | `usageCovered` 参与宿主 L3 核验；离线导出回放保留用于独立 SQLite 审计 |

## M4 三后端互换矩阵实测结果

固定同一双文件 `workspace-write` 任务（修改 `src/client.mjs` + `src/server.mjs`，首审退回 `changes` → 0 唤醒原树修复 `repairs=1` → 独立复审 `pass` → L3 单父提交与裸远端回读）：

- **配置准入（`unit`）**：27/27 通过（M1）。
- **宿主隔离模拟（`test/workflow-matrix.test.mjs`）**：**27/27 通过**（含 3 组纯单后端、8 组无 Codex 断言 `ENOENT`、同后端三会话严格互斥）。
- **核心 7 组真实登录 CLI 实测（`R8_REAL_MATRIX=1`，`codex 0.180.0` / `agy 1.6.7` / `dsh 0.4.0-rc.2` + 真 `workmux` + 隔离 `rex`）**：

| 组合（协调 / 开发 / 审核） | 状态 | 耗时 | 协调员（调用 / 未缓存输入 / 输出） | Worker 4 轮（调用 / 未缓存输入 / 输出） |
| --- | --- | ---: | --- | --- |
| `codex/codex/codex`（纯单后端） | 通过 | 68.7s | `1 / 8,809 / 105` | `4 / 38,014 / 1,345` |
| `agy/agy/agy`（纯单后端，无 Codex） | 通过 | 144.0s | `1 / 19,854 / 625` | `4 / 96,119 / 13,972` |
| `dst/dst/dst`（纯单后端，无 Codex） | 通过 | 46.0s | `1 / 664 / 267` | `4 / 7,066 / 3,210` |
| `agy/dst/agy`（无 Codex 混合） | 通过 | 106.8s | `1 / 19,856 / 756` | `4 / 47,054 / 9,299` |
| `dst/agy/dst`（无 Codex 混合） | 通过 | 169.4s | `1 / 665 / 266` | `4 / 56,020 / 8,626` |
| `codex/agy/dst`（三后端混编） | 通过 | 119.0s | `1 / 7,867 / 105` | `4 / 55,547 / 8,738` |
| `dst/codex/agy`（三后端轮换） | 通过 | 113.9s | `1 / 590 / 275` | `4 / 62,420 / 8,139` |

> 其余 20 组已完成 `unit` 与宿主隔离模拟，未逐一运行真实登录模型。

## R8.5 隔离验收

下表严格区分 R7.2 历史基线、离线夹具回放与 M4 真实登录实测（`R8_REAL_R85=1`，关闭协调员 persistent，`codex` 协调 + `dst` 开发 + `agy` 独立审核，2 步串行含 `step1` 退回原树修复与 6 次运行期 `workflow show`，耗时 161.8s）：

| 样本 | 协调员 | Worker | 合计 |
| --- | --- | --- | --- |
| R7.2 历史调用（基线） | 123 | 24 | 147 |
| R7.2 历史未缓存输入 | 335,285 | 95,326 | 430,611 |
| R7.2 历史输出 | 31,926 | 3,697 | 35,623 |
| R8 离线夹具回放（`unit-only`） | 模拟重规划请求 0 | 合成开发/审核各 2 轮 | 无真实模型用量 |
| **R8.5 真机实测调用**（含首建会话 `setupUsage`） | **1**（2，降 99.2% / 98.4%） | **6**（降 75.0%） | **7**（8，降 95.2% / 94.6%） |
| **R8.5 真机实测未缓存输入**（含首建会话） | **7,965**（15,213，降 97.6% / 95.5%） | **70,055**（降 26.5%） | **78,020**（85,268，降 81.9% / 80.2%） |
| **R8.5 真机实测输出**（含首建会话） | **226**（235，降 99.3%） | **14,647** | **14,873**（14,882，降 58.2%） |

- 重复 / 过期 / 未知回调与纯状态唤醒全为 **0**；`incomplete = 0`、`missingTurns = 0`。

### 复现命令

离线全量工作流测试（含 27 组宿主隔离模拟与 10 项运维韧性回归）：

```sh
node --test test/workflow-*.test.mjs
```

核心 7 组真实登录互换矩阵与 R8.5 真机降本验收（macOS，已登录 `codex` / `agy` / `dsh`，支持 `R8_REAL_MATRIX_FILTER=codex/codex/codex,...` 按组筛选）：

```sh
R8_REAL_MATRIX=1 R8_REAL_R85=1 node --test --test-name-pattern='M4 real ' test/workflow-matrix.test.mjs
```

隔离真 Rex 分屏保留与无 Codex 真实登录端到端验收：

```sh
R8_REAL_LAB=1 R8_REAL_E2E=1 node --test --test-name-pattern='isolated Rex|real Codex-free E2E' test/workflow-host.test.mjs
```

如需运行历史 R7.2 Git 树与临时 Rex 的模拟回放（仍为模拟引擎回执，非登录模型实测）：

```sh
lab=$(mktemp -d /private/tmp/r8-lab.XXXXXX)
env -i HOME="$lab" TMPDIR="$lab" PATH="$PATH" GIT_CONFIG_NOSYSTEM=1 R8_REAL_LAB=1 \
  node --test --test-name-pattern='R7.2' test/workflow-validation.test.mjs
```
