# R8 开发计划

当前状态与接手点见 [multi-agent-handoff.md](multi-agent-handoff.md)，规范以 [workflow-backends.md](workflow-backends.md) 为准。
R1–R7（维护冻结区）及早期 R8.0–R8.4 的历史计划与交付记录已归档至 [archive/r1-r7-history.md](archive/r1-r7-history.md)。

## 总体原则

- **垂直切片交付**：每个里程碑必须以真实可验证的垂直能力收口，不再水平堆砌无真实宿主调用的防御抽象。
- **诚实标注状态**：未经过真实 CLI 与真实工作树执行的模块一律标为 `unit-only / unintegrated`，不宣称端到端通过。
- **运行基线**：Node.js 26 LTS（>= 26.13.1），零外部运行时依赖；日常 R7 监听器保持冻结不自动切换。

## 里程碑路线（M1–M4）

### M1 · 文档止血、角色 Skill 与配置平权（已完成，独立复审通过）

**目标**：消除 `AGENTS.md` 与文档中的新旧规范互搏，落地仓库级角色 Skill 注入，解除 R8 配置与验证核心层按后端名硬编码权限的限制。

- [x] 重写精简 `AGENTS.md`，明确隔离「R8 活跃开发区」与「R1–R7 维护冻结区」。
- [x] 归档 R1–R7 历史流水账至 `docs/dev/archive/r1-r7-history.md`，瘦身 `multi-agent-handoff.md`、`multi-agent-plan.md` 与 `workflow-backends.md`。
- [x] 拆分 `skills/workmux-callback/roles/{common,coordinator,developer,reviewer}.md`，实现 `src/workflow-skill.mjs` 仓库级只读加载与首题拼装（含防串仓与防符号链接校验）。
- [x] 清理 `src/workflow-config.mjs` 与 `src/workflow-validation.mjs` 中按 `harness` 名称硬锁 `proposal` / 单文件 / 单模型名的限制；支持 `step.brief` 与 Boundary Grant（动态拆解）+ Pinned-Steps Grant 双模式。
- [x] 清理源码中与 R8 平权相矛盾的残留注释，重写 27 组配置准入测试（固定多文件 `workspace-write` 与 `proposal`，零后端条件分支）。

**通过门槛**：固定多文件 `workspace-write` 权限下 27 组准入测试全绿（无 `harness` 条件分支）；角色 Skill 首题注入与防串仓测试全绿；全量 `node --test` 与文档链接检查通过。

### M2 · 三后端统一适配器（`src/adapters/`，已完成，独立复审通过）

**目标**：把 Codex、agy、dst 的探测、启动、观测、停止差异完全收口到统一适配器，打破版本硬锁与审核 8 KiB 瓶颈。

- [x] 实现 `src/adapters/{index,codex,agy,dst}.mjs`（`probe` / `launch` / `observe` / `stop` / `verifyReceipt`），以能力探测替代 `0.22.2` / `0.4.0-rc.2` 与单模型名硬锁。
- [x] 放开 `agy` 与 `dst` 在独占工作树内的 `workspace-write` 多文件自主开发，并破除只读审核的 8 KiB `tool_result` 截断限制。
- [x] 在 `src/workflow-validation.mjs` 接入基于原始 `transcript` 完整重算的 `adapter-v1` 回执核验与非阻塞异步验证器 `runCheckAsync`。
- [x] 在 `workflow-events`、`workflow-resources`、`workflow-runner`、`workflow-validation` 补齐显式 `ctx.repo` 参数，解除隐式 `process.cwd()` 耦合。

**实测证据**：全量离线 `node --test` **662/662 通过**；`R8_REAL_CLI=1` 隔离实测确认 `codex 0.180.0`、`agy 1.6.7`、`dsh 0.4.0-rc.2` 均完成 >22 KiB 只读审核与双文件自主 `workspace-write`。

### M3 · 最小 R8 本地执行宿主与无 Codex 端到端闭环（已完成，独立复审通过）

**目标**：补齐缺失的生产执行层，让 R8 不再停留在单测夹具中。

- [x] 新增 `src/workflow-host.mjs` 与 `workmux-callback workflow run <plan> [--goal] [--session <SID>] [--commit] [--push] [--remote] [--retire]` 最小本地执行宿主，串联 `driveWorkflow`、Workmux 建树、Rex 显式会话后台状态标签页（不抢焦点、退出精确 `block close`）与三个 `BackendAdapter`。
- [x] 让 `workflow submit/revise/show/watch` 支持 Codex/agy/dst 任一绑定后端（不再硬编码只认 `CODEX_THREAD_ID`），同时保持原有防伪造绑定边界。
- [x] 补齐异步 Git 交付（临时索引单父提交 + 远端 URL 绑定 + SIGTERM 让出拦截）、确定失败/撤权/快照异常原子释放名额、单树多前置汇合与已完成计划显式 `--retire` 回收。
- [x] 跑通 `workflow-backends.md` 开篇示例：**agy 主持 + dst 多文件直接开发/测试/原树退回修复 + 另一 agy 独立审核**（全程 `codex` 不在 `PATH`）。

**实测证据**：全量离线 `node --test` **726/726 通过**（8 项 opt-in 实测默认跳过）；`R8_REAL_LAB=1` 确认隔离真 Rex 分屏保留通过；`R8_REAL_E2E=1` 隔离临时仓库 + 真实 `workmux` + 隔离 `rex` + 真实登录 `agy 1.6.7` / `dsh 0.4.0-rc.2` 跑通完整 L0–L3（含首审 `changes` 退回、0 唤醒原树修复 `repairs=1` / `coordinator.calls=1` / `wakes=0`、独立复审 `pass`、单父提交与裸远端推送回读）。

### M4 · 互换轮换矩阵与 R8.5 成本/恢复验收（已完成，独立复审通过）

**目标**：按实测结果验证三后端互换与真实降本目标。

- [x] 新增 `test/workflow-matrix.test.mjs`，以固定双文件 `workspace-write` 退回修复任务完成全 **27 组宿主隔离模拟**（零按后端降权/缩文件分支）及 **10 项生产运维韧性回归**（单窗单树排队、非强制工作树回收防误删、SIGTERM 崩溃与丢失回执重启对账、人工编辑/移 `HEAD`/撤权接管保护）。
- [x] 修复实机矩阵暴露的两项生产缺陷：`src/adapters/codex.mjs` 增加 `--ignore-user-config --web-search disabled`（消除用户 MCP 泄漏与输入膨胀），`src/workflow-host.mjs` 审核首题改为三后端中立表述并明确 `passed: true` 语义。
- [x] 完成核心 **7 组真实登录 CLI 互换实测**（`R8_REAL_MATRIX=1`：3 组纯单后端 `codex/codex/codex`、`agy/agy/agy`、`dst/dst/dst` + 4 组混合 `agy/dst/agy`、`dst/agy/dst`、`codex/agy/dst`、`dst/codex/agy`，含 4 组无 Codex `ENOENT`），均跑通真 `workmux` + 隔离 `rex` + 退回原树修复 L3；其余 20 组已完成 `unit` 与宿主隔离模拟，真实登录按需扩展。
- [x] 关闭被测协调员 persistent，完成 **R8.5 真实登录双步跨回合降本实测**（`R8_REAL_R85=1`，`codex` 协调 + `dst` 开发 + `agy` 独立审核，含首步退回修复与 6 次运行期 `workflow show`）：
  - 主协调员调用 **1 次**（含 1 次初始化会话 2 次）vs R7.2 基线 123 次（降幅 **99.2%** / 含初始化 **98.4%**，达标 ≤24 / ≥80%）；重复/过期/未知/纯状态唤醒全为 **0**；
  - Worker 6 次 / 70,055 未缓存输入（较基线 24 次 / 95,326 下降 26.5%），总未缓存输入 78,020（含初始化 85,268，较基线 430,611 下降 **81.9%** / **80.2%**），无隐性成本转移，`incomplete=0`、`missingTurns=0`。

**实测证据**：全量离线 `node --test` **765/765 通过**（16 项 opt-in 实测默认跳过），独立只读复审 `VERDICT: PASS`。详表见 [workflow.md](workflow.md)。

### M5 · 自然语言一键编排与分级信任入口（`workflow quick`，已完成，独立复审通过）

**目标**：消除手写 Grant JSON、手抄会话 UUID、切换多条命令与生硬弹窗的摩擦，支持在主分支任意 Codex / agy / dst 对话（本机 / Rex / SSH 通用）中以自然语言直接发起编排，同时守住受管 Worker 禁递归与 GitHub 回调先只读分析底线且零干扰 R7 绑定。

- [x] 新增 `src/workflow-quick.mjs` 与 `workmux-callback workflow quick`，统一支持 **模式 C（当前对话直编，默认，0 额外协调员调用，支持 `--files/--brief` 与 `--steps-file`）** 与 **模式 A（自主 `--lead`，自动初始化独立协调员会话）**，无弹窗与 `--confirm` 摩擦，直接兼容本机 / Rex / SSH。
- [x] 落地分级信任硬防线：`src/adapters/index.mjs` 对三后端所有受管子进程注入 `WORKMUX_WORKER=1`，`workflow quick` 入口硬拒绝 `WORKMUX_WORKER` 与 linked worktree 调用（零副作用），并在模式 A 与模式 C 均排除发起会话自审。
- [x] 在 `src/workflow-coordinator.mjs` 与 `src/workflow-runner.mjs` 最小支持计划级 `quick: true` 策略作用域（绝不读写 `.local/workmux-callback/coordinator.json`），并将 `ctx.owner` 纳入审核者 `excludedViewers` 去重防自审。
- [x] 新增 `skills/workmux-callback/r8-quick.md`（明确人类主对话直启、受管 Worker 禁递归、GitHub 回调一律先出只读分析报告待人类授权再开启工作流）并在 `SKILL.md` 的 R8 小节增加 3 行入口（R1–R7 零改动）；新增 `test/workflow-quick.test.mjs`。

**实测证据**：全量离线 `node --test` **788/788 通过**（18 项 opt-in 实测默认跳过），独立只读复审 `VERDICT: PASS`；无弹窗真实 CLI `R8_REAL_QUICK=1` 实测通过模式 C（含首审退回原树修复，150.8s，0 协调员调用，L3）与模式 A（114.2s，自动初始化 `agy` 协调员，L3），且均确认 R7 `coordinator.json` 零改动。
