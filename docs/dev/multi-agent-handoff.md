# 当前开发交接

接手前只读：[AGENTS.md](../../AGENTS.md) + 本文 + 目标模块源码。
详细架构与历史记录分别见 [workflow-backends.md](workflow-backends.md)、[multi-agent-plan.md](multi-agent-plan.md) 和 [archive/r1-r7-history.md](archive/r1-r7-history.md)。

## 当前基线

- **分支**：`feat/r8-workflow`（重构前快照 `485b6f3`，基于 Node.js 26 LTS `>= 26.13.1`）。
- **日常环境**：R1–R7（`worker`、`github`、旧 `watch`）保持维护冻结态，未切换日常绑定或监听器。

## 真实状态矩阵（区分单测与实测）

| 模块 / 能力 | 实际状态 | 说明 |
| --- | --- | --- |
| R8 文档、角色 Skill 与配置平权（M1） | `unit-only / 已完成` | 独立复审通过：已瘦身 `AGENTS.md`、归档 R1–R7 流水账、统一 `workflow-backends.md` 规范、落地 `skills/workmux-callback/roles/` + `src/workflow-skill.mjs`，并解除 `workflow-config` 按后端锁死权限与单模型名的限制（固定多文件 `workspace-write` / `proposal` 27 组无分支准入全绿） |
| `src/workflow-*.mjs`（契约/配置/状态机/资源/验证/视图/用量） | `unit-only` | 全部有离线单测与合成夹具覆盖，但 **`driveWorkflow` / `coordinateWorkflow` / `runPacketReview` 在生产入口中零调用** |
| 统一后端适配器 `src/adapters/{codex,agy,dst}.mjs` | `未开始（M2）` | 现有 `agy-interactive` / `dst-interactive` 属于 R7 只读/提案路径，硬锁版本与模型，尚无 agy/dst `workspace-write` 适配 |
| R8 本地执行宿主（`workflow run`） | `未开始（M3）` | 缺失连接 CLI、Rex、Workmux 与真实后端的执行进程 |
| R8.5 登录模型跨回合降本验收 | `未验收（M4）` | 尚无真实登录调用对比数据 |

## 历史用量基线（R8.5 对照基准）

来自 R7.2 同场景匿名统计（按响应去重，未含 agy/dst 及未匹配子代理）：

| 样本 | 调用次数 | 未缓存输入 token | 输出 token |
| --- | ---: | ---: | ---: |
| R7.2 主协调员（8 次续接） | 123 | 335,285 | 31,926 |
| R7.2 Worker（5 个 Codex） | 24 | 95,326 | 3,697 |
| R8.5 目标（关闭 persistent） | 协调员 ≤ 24，纯状态/重复 0 | 同步对比总用量 | 同步对比总输出 |

## 当前阻塞与下一步

1. **M1 已收口**（待按授权提交）：文档止血、仓库级角色 Skill 注入、Boundary Grant + `step.brief` 及 27 组固定权限准入回归均已通过独立复审与全量测试。
2. **下一步（M2）**：实现 `src/adapters/{codex,agy,dst}.mjs`（能力探测替代 `0.22.2` / 单模型硬锁、支持独占工作树 `workspace-write` 与无 8 KiB 上限的只读审核），并异步化 `workflow-validation.mjs` 测试执行与显式 `repo` 参数。
