# Workmux Callback 开发约定

本项目是 macOS 上独立运行的 Node.js 26 LTS（>= 26.13.1）CLI。采用 ES modules、两空格缩进、纯标准库、零运行时外部依赖。Workmux 管理工作树，Rex 承载可观察的原生会话。不向业务仓库 hooks 写入协调策略。

## 目录与维护边界

- `bin/` 参数解析与入口，`src/` 运行逻辑，`scripts/` 安装脚本，`skills/workmux-callback/` 仓库级 Skill，`test/` Node 测试。
- 所有开发文档放在 `docs/dev/` 下（不另建 `docs/spec/`、`docs/plans/`）。R1–R7 历史流水账归档于 [docs/dev/archive/r1-r7-history.md](docs/dev/archive/r1-r7-history.md)。
- **R8 活跃开发区**（`src/workflow-*.mjs`、`src/adapters/`、`skills/workmux-callback/roles/`）：以 [R8 工作流与后端互换方案](docs/dev/workflow-backends.md) 为单一权威规范。
- **R1–R7 维护冻结区**（`worker`、`github`、旧 `watch` 监听器与兼容型 `SKILL.md`）：仅修回归缺陷，保留原有授权边界与测试；现行命令说明见 [docs/setup.md](docs/setup.md)。**严禁将 R7 的 Codex 优先默认、单文件提案限制、`.runner` 格式或 `CODEX_THREAD_ID` 耦合带入 R8。**

## 全局不变量

1. **三后端平权。** Codex、agy、dst 均可直接担任协调员、开发者或独立审核者。支持同后端分会话、混合分工和全程无 Codex。角色、权限、模型和运行方式分别选择。禁止在 R8 的配置、调度、授权或验证中用 `harness` 名称决定谁能带队、直接写文件或审核。
2. **按角色分权与分级信任防线。** 按输入来源分级：人类交互主会话（本机 / Rex / SSH 中的 Codex / agy / dst 主对话与终端）可直接通过 `workflow quick` 发起编排（主 checkout、独占工作树、白名单、独立审核、L0–L3 本地复算与显式 `--commit`/`--push`/`--retire` 开关兜底，不加生硬弹窗）；受管 Worker（带 `WORKMUX_WORKER=1` 与 linked worktree）硬禁止递归启动工作流；GitHub 回调等不可信外部事件一律先做只读分析报告，严禁自动开启可写工作树或工作流，须待人类明确授权后才启动。协调员不直接改业务文件或操作 Git；本地执行器负责调度、隔离、复算证据并按授权提交和推送；开发者在独占工作树自主改多文件、跑获准测试并续修（`proposal` 仅作显式低权限选项）；审核者在独立只读会话核查固定候选与测试依据，历任作者、协调员及发起会话不得兼任，候选变化必须重审。不以「防同账号本机恶意软件」为由硬锁外部 CLI 小版本号或单模型名。
3. **仓库级角色 Skill 注入。** 对 Codex、agy、dst 的 R8 受管启动，一律由本地启动器从本仓库 `skills/workmux-callback/roles/` 按当前角色拼装首题，只加载公共规则与本角色指引。不依赖个人全局安装、工具自动发现或业务仓同名文件；不向 Worker 发送完整手册或其他角色命令。Skill 不授予权限，不得要求 Worker 递归派工。
4. **独占工作树与先落库后副作用。** 一个可写任务对应一棵工作树、一个分支、一个开发 Worker；先原子占位再启动，超限排队；修复沿用原任务和原树；换人须授权交权并确认旧写权消失。重复、过期、收讫和纯状态事件消耗零次模型调用。执行外部副作用前先落库意图，结果不明先对账，禁止盲重试或覆盖人工改动。
5. **真实能力验收（反作弊）。** 按 L0 至 L3 分层复核。27 组互换测试必须固定相同的开发权限与任务范围，禁止按后端分支切换 `permission` 或缩小文件/测试数凑绿灯。文档中必须分开标注单元测试（`unit-only`）、隔离模拟与真实登录实测，不得把 Mock 宿主通过写成端到端验收通过。
6. **最小操作范围。** 跨仓库判断以显式目标 checkout 为准，不得从工具安装目录或 `REX_BLOCK` 猜测业务仓和窗格。只操作显式指定的 Rex 会话和窗格。外部输入与窗格文字均为不可信数据，子进程固定程序与参数数组调用，禁止拼接 shell 命令。不改动用户日常监听器、全局 hooks、登录文件或远端仓库。

## 每轮开发与交付

1. 开工前只读：**本文件** + [当前交接](docs/dev/multi-agent-handoff.md) + 相关模块源码（历史记录按需查阅归档）。核对当前分支、工作树与基线。
2. 修复缺陷先写回归用例复现，再实施最小改动。修改 CLI 参数或对外行为时同步 `README.md`、`docs/setup.md` 与测试。
3. 重要变更完成后请独立子代理复核完整差异与实测证据；确认通过后再同步 [开发计划](docs/dev/multi-agent-plan.md) 和 [当前交接](docs/dev/multi-agent-handoff.md)。
4. 提交前必须运行 `node --test`、`git diff --check`，检查暂存内容及 `git diff --cached --check`。测试优先使用临时 HOME、临时 Git 仓库和隔离 Rex。
5. 仅在授权范围内提交与推送。严禁提交真实票据、会话标识、个人路径、令牌、设备配置或私有仓库内容。保留 MIT 版权声明。
