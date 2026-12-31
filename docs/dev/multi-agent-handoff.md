# 当前开发交接

接手前只读：[AGENTS.md](../../AGENTS.md) + 本文 + 目标模块源码。
详细架构与历史记录分别见 [workflow-backends.md](workflow-backends.md)、[multi-agent-plan.md](multi-agent-plan.md) 和 [archive/r1-r7-history.md](archive/r1-r7-history.md)。

## 当前基线

- **分支**：`feat/r8-workflow`（M1 `95f53fe` + M2 `5f02060`，Node.js 26 LTS `>= 26.13.1`）。
- **日常环境**：R1–R7（`worker`、`github`、旧 `watch`）保持维护冻结态，未切换日常绑定或监听器。

## 真实状态矩阵（区分单测与实测）

| 模块 / 能力 | 实际状态 | 说明 |
| --- | --- | --- |
| R8 文档、角色 Skill 与配置平权（M1） | `已完成（95f53fe）` | 独立复审通过；`AGENTS.md` 瘦身、R1–R7 归档、角色 Skill 注入、Boundary Grant + `step.brief`、固定权限 27 组无分支准入全绿 |
| 三后端统一适配器与异步/显式仓库核心（M2） | `已完成（5f02060，含真实 CLI 实测）` | 独立复审通过，全量离线 **662/662 通过**；`R8_REAL_CLI=1` 实测确认本机 `codex 0.180.0`、`agy 1.6.7`、`dsh 0.4.0-rc.2` 均跑通 >22 KiB 只读审核与双文件自主 `workspace-write`；`adapter-v1` 回执重算、`runCheckAsync` 与显式 `ctx.repo` 已就绪 |
| `src/workflow-*.mjs` 状态机与验证核心 | `unit-only` | 已有完整离线与跨仓库单测覆盖，待 M3 本地执行宿主接入生产循环 |
| R8 本地执行宿主（`workflow run`） | `进行中（M3）` | 正在构建连接 `driveWorkflow`、`src/adapters/`、Workmux/Rex 与三后端 CLI 控制的最小执行宿主 |
| R8.5 登录模型跨回合降本验收 | `未验收（M4）` | 需在 M3 宿主闭环后关闭 persistent 实测 |

## 历史用量基线（R8.5 对照基准）

来自 R7.2 同场景匿名统计（按响应去重，未含 agy/dst 及未匹配子代理）：

| 样本 | 调用次数 | 未缓存输入 token | 输出 token |
| --- | ---: | ---: | ---: |
| R7.2 主协调员（8 次续接） | 123 | 335,285 | 31,926 |
| R7.2 Worker（5 个 Codex） | 24 | 95,326 | 3,697 |
| R8.5 目标（关闭 persistent） | 协调员 ≤ 24，纯状态/重复 0 | 同步对比总用量 | 同步对比总输出 |

## 当前阻塞与下一步

1. **正在推进 M3**：实现最小 R8 本地执行宿主（`src/workflow-host.mjs` + `workmux-callback workflow run <plan>`），支持三后端（Codex/agy/dst）绑定与 CLI 入口，串联 `driveWorkflow`、`src/adapters/`、Workmux 建树、`runCheckAsync` 与本地 Git 提交/推送回读。
2. **M3 验收门槛**：在隔离临时仓库 + 真实 CLI 完整跑通 **agy 主持 + dst 多文件直接开发/测试/原树退回修复 + 另一 agy 独立审核** 全程无 Codex L0–L3 闭环。
