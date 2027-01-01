# 当前开发交接

接手前只读：[AGENTS.md](../../AGENTS.md) + 本文 + 目标模块源码。
详细架构与历史记录分别见 [workflow-backends.md](workflow-backends.md)、[multi-agent-plan.md](multi-agent-plan.md) 和 [archive/r1-r7-history.md](archive/r1-r7-history.md)。

## 当前基线

- **分支**：`feat/r8-workflow`（M1 `95f53fe` + M2 `5f02060` + M3 `a3344d9`，Node.js 26 LTS `>= 26.13.1`）。
- **日常环境**：R1–R7（`worker`、`github`、旧 `watch`）保持维护冻结态，未切换日常绑定或监听器。

## 真实状态矩阵（区分单测与实测）

| 模块 / 能力 | 实际状态 | 说明 |
| --- | --- | --- |
| R8 文档、角色 Skill 与配置平权（M1） | `已完成（95f53fe）` | 独立复审通过；`AGENTS.md` 瘦身、R1–R7 归档、角色 Skill 注入、Boundary Grant + `step.brief`、固定权限 27 组无分支准入全绿 |
| 三后端统一适配器与异步/显式仓库核心（M2） | `已完成（5f02060，含真实 CLI 实测）` | 独立复审通过，全量离线 **662/662 通过**；`R8_REAL_CLI=1` 实测确认本机 `codex 0.180.0`、`agy 1.6.7`、`dsh 0.4.0-rc.2` 均跑通 >22 KiB 只读审核与双文件自主 `workspace-write`；`adapter-v1` 回执重算、`runCheckAsync` 与显式 `ctx.repo` 已就绪 |
| 最小 R8 本地执行宿主与无 Codex 闭环（M3） | `已完成（a3344d9，含真实 E2E 与真 Rex 实测）` | 独立复审通过（6 轮 Codex 复审迭代 + 最终只读复核 `PASS`），全量离线 **726/726 通过**；`R8_REAL_LAB=1` 实测隔离真 Rex 后台标签页与精确 `block close` 分屏保留；`R8_REAL_E2E=1` 实测无 Codex（`ENOENT`）真实 `agy` 协调 + `workmux` 建树 + 隔离 `rex` + `dsh` 双文件开发/退回原树修复 + 独立 `agy` 复审达 L3（`repairs=1`, `coordinator.calls=1`, `wakes=0`） |
| 27 组互换矩阵与 R8.5 登录模型跨回合降本验收（M4） | `待启动（M4）` | 需在 M3 宿主上先实测 3 组纯单后端与关键混合组，再关闭 persistent 实测 R8.5 降本、排队、回收与断线恢复 |

## 历史用量基线（R8.5 对照基准）

来自 R7.2 同场景匿名统计（按响应去重，未含 agy/dst 及未匹配子代理）：

| 样本 | 调用次数 | 未缓存输入 token | 输出 token |
| --- | ---: | ---: | ---: |
| R7.2 主协调员（8 次续接） | 123 | 335,285 | 31,926 |
| R7.2 Worker（5 个 Codex） | 24 | 95,326 | 3,697 |
| R8.5 目标（关闭 persistent） | 协调员 ≤ 24，纯状态/重复 0 | 同步对比总用量 | 同步对比总输出 |

## 当前阻塞与下一步

1. **M3 已收口**：等待用户确认后启动 **M4（27 组三后端互换矩阵与 R8.5 成本/恢复验收）**。
2. **M4 执行重点**：
   - 固定同一多文件 `workspace-write` 退回修复任务，分列 `unit` / 隔离模拟 / 真实登录实测（先跑 3 组纯单后端：全 Codex / 全 agy / 全 dst + 关键混合组，再补全 27 组矩阵）；
   - 关闭被测协调员 persistent，按 R7.2 同场景实测主协调员调用 ≤ 24 次（降幅 ≥ 80%）、纯状态/重复/过期事件 0 次调用，并同步核对 Worker 与总 Token 用量；
   - 实测并发排队、非强制工作树回收、断线/重启对账与人工接管保护。
