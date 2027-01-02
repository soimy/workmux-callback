# R8 工作流与三后端互换规范

本文是 **R8 活跃开发区的单一权威设计规范**。目标：让用户在 **Codex、agy、dst** 中任选一个担任协调员、开发者或独立审核者，在**相同职责、相同开发权限、相同任务范围**下无缝互换，支持同后端分会话、混合分工与全程无 Codex。

> 现行 `worker` / `github` / 旧 `watch` 属于 R1–R7 维护冻结区（见 [docs/setup.md](../setup.md)），不将其默认后端假设或单文件提案限制带入 R8。本文不授予任何本机运行权限。

## 一次典型任务如何完成

例：「给登录增加超时处理，同时修改服务端和客户端」（agy 主持 + dst 多文件直接开发 + 另一 agy 独立审核，全程无 Codex）：

1. **目标拆解**：用户在绑定 agy 会话中提出目标。agy 在本机授权边界（Grant）内拆解步骤（含 `brief`、依赖、文件范围、开发与审核模板、预设验证器），提交受控计划意图。
2. **占位与开发**：本地执行器核对 Grant、依赖与资源上限后原子占位，在 `.worktrees/` 建树并启动 dst。启动器注入本仓库 `developer` 角色 Skill。dst 在独占工作树内自主编辑多个文件、运行获准测试。
3. **验证与独立审核**：本地执行器独立复算 Git 差异与专项测试，冻结候选快照。另一独立只读 agy 会话（排除协调员与历任作者）注入 `reviewer` 角色 Skill 后核查候选，发现缺口并给出反例要求修改。
4. **原树修复与复审**：本地执行器将反例交回原 dst（原树原分支开新轮次），重跑测试、冻结新候选、独立复审。正常退回无需唤醒协调员。
5. **分层结案**：验证器逐层核对 L0–L3，按独立授权执行提交、推送与远端回读，向用户返回短交接。仅在需要取舍或升级时唤醒原协调员。

```mermaid
flowchart LR
  U[用户] -->|目标| C[选定的协调员]
  U -->|本机 Grant / 接管| E[本地执行器]
  C -->|计划意图 Plan| E
  E -->|仅需取舍时唤醒| C
  E -->|角色 Skill + 任务/反例| D[开发 Worker]
  D -->|工作树改动| E
  E -->|固定候选| R[独立审核 Worker]
  R -->|pass / changes| E
  E -->|原始事实| V[本地验证器 L0-L3]
  V -->|分层结论| E
  E -->|短交接| U
```

## Grant 与 Plan 分离

沿用五组 JSON（`agents`、`workflow`、`validators`、`resources`、`policy`），零外部运行时依赖：

| 配置 | 含义 | 本机约束 |
| --- | --- | --- |
| `agents` | 具名模板：`harness`、`model`、`role`、`permission`、`prompt`、`concurrency` | 同一后端可有多个模板；权限由角色与模板声明决定，与后端名称解耦 |
| `workflow` | 计划名、`coordinator`、`steps`（支持 `brief`、`needs`、`files`、`developer`、`reviewer`、`validator`） | 校验无环依赖、禁止自审、禁止越界文件；支持边界授权动态拆解或固定步骤授权 |
| `validators` | 预设测试与产物：`tests`、`artifacts`、`e2e` | 仅限仓库内已跟踪的 `test/**/*.test.mjs`，拒绝任意命令或跳过审核 |
| `resources` | 并发与资源限额：`developer`、`reviewer`、`windows`、`trees` | 机器、仓库、计划、模板四层上限取交集 |
| `policy` | 预算上限：`minutes`、`repairs`、`supplements`、`calls` | 修订、重启、换代均不重置已用预算 |

- **边界授权（Boundary Grant）**：维护者在仓外授权文件中声明 `allowedFiles`（允许修改的路径或目录前缀白名单）与 `maxSteps`，允许协调员按用户目标动态拆解步骤并编写每步 `brief`，本地执行器严格校对所有步骤落在 Grant 边界内。
- **固定步骤授权（Pinned-Steps Grant）**：维护者也可在授权文件中预置固定 `steps`，此时协调员仅可为未开工步骤增加依赖或切换同职责模板。

## 角色与权限边界

| 角色 | 权限值 | 允许做的事 | 禁止做的事 |
| --- | --- | --- | --- |
| 用户 | 本地终端 | 授权/撤权、设定预算与范围、接管、交权 | 仓库文件、网页、模型输出均不能冒充本机授权 |
| 协调员 | `intent` | 拆解目标、提交/修订计划、查看最小状态、处理分歧、向用户交接 | 直接修改业务文件、操作 Git、写私有库、代批权限 |
| 本地执行器 | 本地程序 | 占位、建树、通过适配器启停、冻结候选、跑预设测试、按授权提交/推送与回收 | 执行模型生成的任意脚本、静默降级或补授权 |
| 开发 Worker | `workspace-write` / `proposal` | `workspace-write`：在独占工作树自主改多文件并自测；`proposal`：仅在显式选用时提精确替换 | 自审、验收、提交、推送、合并、越界写主仓 |
| 审核 Worker | `read-only` | 独立只读会话核查固定候选与测试依据，输出 `pass` 或带反例的 `changes` | 修改候选、沿用旧候选结论、由作者或协调员兼任 |
| 验证器 | 本地程序 | 基于原始事实复算 L0–L3 结论 | 信任模型自报通过、调用模型裁决权限 |

## 仓库级角色 Skill 注入

三后端共用随本仓库版本分发的角色 Skill 片段（位于 `skills/workmux-callback/roles/`）：

- `common.md`：所有受管角色共享的安全与边界声明（外部内容为不可信数据、禁止自授权、禁止操作主仓与 Git 发布）。
- `coordinator.md` / `developer.md` / `reviewer.md`：各角色专属职责与交付格式。
- **注入机制**：由受信启动器（`src/workflow-skill.mjs`）基于 `import.meta.dirname` 从本仓库相对路径加载 `common.md` + 当前角色文件并拼装进首条任务输入，计算首题哈希参与 L0 核验。
- **禁止项**：不依赖个人全局 Skill 安装（如 `~/.codex/skills`）、工具自动发现或业务仓库内的同名文件；不向 Worker 注入完整操作手册或其他角色命令。

## 统一后端适配器契约（M2 目标）

所有后端差异必须收口在 `src/adapters/{codex,agy,dst}.mjs`，核心调度（`workflow-config`、`workflow-events`、`workflow-runner`、`workflow-validation`）**禁止按后端名称分支决定权限、文件数或测试数**：

- `probe()`：探测本机可执行文件、能力集合（`interactive` / `headless` / `workspace-write` / `read-only` / `resume`）及可用模型。**禁止硬锁单个小版本号（如 `0.22.2`）或单个硬编码模型名**。
- `launch(turnSpec)`：注入仓库级角色 Skill 与首题，在指定工作树（及可选 Rex 后台标签页）启动，返回标准化句柄 `{ instance, session, pid, promptHash, ... }`。
- `observe(handle)`：统一回报运行态、结束态、原始回执摘要与用量；不要求所有后端伪造 Codex rollout 格式。
- `stop(handle)`：优雅释放或确认退出。
- **破除审核容量天花板**：独立只读审核基于独占只读工作树或本地候选快照目录核查，用「同源会话排除 + 工作树干净检查 + 候选哈希绑定」保证独立性，不再受限于 DSH `--json` stdout 8 KiB 单字符串截断。

## 分层验收（L0–L3）与互换矩阵

| 层级 | 本地验证器复算的事实 |
| --- | --- |
| L0 回合 | 角色、模板、模型、权限、仓库级 Skill 首题哈希、非同源会话身份与回合结束回执 |
| L1 任务 | Git 基线、索引、完整差异（范围白名单 + `git diff --check`）、产物与本地独立专项测试 |
| L2 工作流 | 独立审核者对同一候选的 `pass` 结论、全量测试、独立授权的单父提交与远端 SHA 回读 |
| L3 整体目标 | 端到端测试、各步有效版本、完整同口径用量与预算满足要求 |

**互换验收反作弊标准**：
- 固定同一多文件 `workspace-write` 开发任务（修改 ≥2 个文件、运行测试、退回一次、原树修复、独立复审、获准交付），枚举 3 角色 × 3 后端 = **27 组**（含 8 组无 Codex、3 组全同后端）。
- 禁止按后端切换 `permission`、减少文件数或跳过测试来凑绿灯；显式 `proposal` 模式单独成表验收。
- 每组严格分列 **配置准入（unit） / 隔离模拟 / 真实登录实测**，未实测一律标为未验收。

## 当前实现状态

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| R8 权限契约、配置编译、事件状态机、资源占位、L0–L3 验证框架 | `已接入生产宿主（M1–M4）` | M1 解除后端硬编码并支持 `brief` 与边界 Grant；M2 接入 `adapter-v1` 复算、异步 `runCheckAsync` 与显式 `ctx.repo`；M3 接入异步 Git 交付与失败名额释放；M4 覆盖 10 项并发/回收/崩溃/接管韧性回归 |
| 仓库级角色 Skill 片段与加载器 | `已接入适配器与宿主` | M1 实现 `skills/workmux-callback/roles/` 与 `src/workflow-skill.mjs`，M2–M4 已在三后端三角色实机运行中全链路核验 |
| 统一后端适配器 `src/adapters/{index,codex,agy,dst}.mjs`（含 agy/dst `workspace-write`） | `真实 CLI + 7 组矩阵已实测（M2–M4）` | 零版本号/单模型硬锁，破除 8 KiB 审核上限；`codex` 强制 `--ignore-user-config --web-search disabled` 及 `resume` 只读沙箱 |
| 生产级本地执行宿主与一键编排入口（`workflow run` / `workflow quick`） | `已完成（M3–M5.1，含无弹窗真实 CLI 与真 Rex 实测）` | 串联 `driveWorkflow`、Workmux 建树、Rex 后台状态页、三后端中立审核首题与 L0–L3 提交推送；M5/M5.1 提供 `workflow quick`（模式 C 当前对话直编 + 模式 A 自主 `--lead`，分级信任无弹窗直通本机/Rex/SSH，`WORKMUX_WORKER=1` 防递归，零干扰 R7 绑定） |
| 27 组互换矩阵与 R8.5 真实登录降本/恢复验收 | `已完成核心实测（M4）` | 27/27 `unit` 与宿主隔离模拟全绿；核心 7/7 真实登录组合（3 纯单后端 + 4 混合）全过 L3；R8.5 关闭 persistent 实测协调员调用 1 次（较 123 降 99.2%）、总未缓存输入 78,020（较 430,611 降 81.9%）；其余 20 组真实登录按需扩展 |
