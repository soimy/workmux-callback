# R8 本地工作流

## R8.0 契约和只读回放

`workflow-contract.mjs` 仅校验意图。身份、有效的逐动作许可、绑定和策略由本机解析。外部只能提出动作和所见版本，版本必须完整匹配计划、绑定、策略、代次、轮次、候选。计划尚无候选时用 null。授权未知、现场接管、作者自审、字段多余或版本变化均拒绝。通过此检查仍须在实际动作前核对状态、时限、依赖、资源和证据。它不提供进程隔离，同一账号受信的限制沿用[现有架构](architecture.md#数据生命周期)。

| 身份 | 受控输入 | 返回上限与限制 |
| --- | --- | --- |
| 本机用户 | authorize、revoke、stop、takeover、transfer | 授权版本及执行状态。只有本机维护入口可改许可，仓库配置和模型输出无效 |
| 绑定协调员 | submit、revise、show | 计划意图、状态摘要、下一步。不能直接写库、回执、业务文件或调用 Git |
| 本地执行器 | reserve、launch、release、retire、commit、push | 预留和核实结果。提交和推送分别授权并回读，结果不明冻结 |
| 开发者 | develop | 原任务工作树和限定范围，不能验收 |
| 独立审核者 | inspect、review | 固定候选、测试依据及只读结论，拒绝同一作者和已变化的候选 |
| 验证器 | validate | 只读复算原始依据并给出分层结果，不能授权或执行模型建议 |

R7 的 `bin/workmux-callback.mjs` 参数白名单和 `workers.workerCommand` 保持原行为。其 `plan/pending` 走主目录绑定，`reserveStep` 占位，`collect/next` 各自在事务内封批，`ack` 只确认收讫。这些入口会写库，不能当回放接口。旧 `review/verify/apply/dispatch` 与 R8 协调员意图区分。旧 `inspect` 复算 `worker-audit` 及 `candidateSnapshot`，不以自报代替。R8.0 没有接管旧调度，也没有向协调员开放新的授权命令。

### 复现口径

运行 `node --test test/workflow-baseline.test.mjs`。样本为临时目录下关闭写入的合成 SQLite 导出，使用回滚日志模式。只读 `replayUsage(file)` 仅需三张表，不接受活动 WAL 库。不读取会话、正文、价格或真实批次，不入队。列名如下。

- turns(thread, turn, role, started, batch) 以线程和回合唯一关联 coordinator 或 worker。普通回合的 batch 为空。
- callbacks(id, sent, ack, expires) 使用同一时钟，先收讫后唤醒归 late，到期归 expired，其余有效项归 valid，缺失或时序矛盾归 unknown。
- token_usage_record(thread, turn, response, input, cached, output) 按全局响应标识去重，未缓存输入等于输入减缓存。冲突即停。有效但未匹配的调用独列 unmatched，缺损计数列 incomplete，无有效关联的回合列 missingTurns。以上有缺口时不能声称达到调用门槛。

用[交接表](multi-agent-handoff.md#调用与用量基线)的边际总量验证算法。合成分布没有历史逐响应含义。101 回合和 45 个 Worker 的全样本包含子样本，不再累加 30 个批次或 R7.2 的 8 次续接、5 个 Worker。后者合计 147 次、未缓存输入 430,611、输出 35,623。未匹配子代理、agy、dst 和费用均无法由该样本得出。实测新流程须另采集同口径的独立记录。
