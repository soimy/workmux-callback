import { workflowState } from "./workflow-events.mjs";

const labels = {
  ready: "就绪", waiting: "等待依赖", frozen: "依赖失效", uncertain: "结果不明", budget: "预算不足",
  queued: "排队", starting: "启动待确认", running: "执行中", idle: "等待释放", closing: "关页待确认",
  "waiting-result": "待验证", completed: "完成", blocked: "受阻", fail: "退回修复",
  inconclusive: "证据不足", escalate: "待重新规划", active: "进行中", paused: "已暂停", expired: "已过期",
};

const next = {
  completed: "保留验收记录", waiting: "等待上游验收", frozen: "重新核对上游", uncertain: "核对原动作，勿重试",
  budget: "等待用户决定", queued: "等待可用名额", starting: "核对启动回执", running: "等待本轮回执",
  idle: "核对回收条件", closing: "核对原窗口", blocked: "保留现场并核对证据", fail: "原任务修复后重审",
  inconclusive: "核对补证", escalate: "协调员修订计划", paused: "等待用户恢复", expired: "停止新动作",
};

export function workflowView(db, ctx) {
  db.exec("BEGIN");
  const flow = workflowState(db, ctx);
  const { spec } = flow;
  const jobs = db.prepare("SELECT data FROM allocations WHERE repo=?").all(flow.repo)
    .map(row => JSON.parse(row.data)).filter(j => j.plan === ctx.plan && j.policy === flow.policy && j.binding === flow.binding);
  const status = flow.status !== "completed" && ctx.now() >= spec.deadline ? "expired" : flow.status;
  const occupied = {
    developer: jobs.filter(j => j.busy && j.role === "developer").length,
    reviewer: jobs.filter(j => j.busy && j.role === "reviewer").length,
    windows: jobs.filter(j => j.window).length, trees: jobs.filter(j => j.tree).length,
    queued: jobs.filter(j => j.state === "queued").length,
  };
  const tasks = spec.steps.map(step => {
    const task = flow.tasks[step.id];
    const job = jobs.find(j => j.id === step.id);
    const peer = jobs.find(j => j.source === step.id && j.state !== "closed");
    const active = peer ?? job;
    const state = ["waiting-result", "fail"].includes(task.status) && active && labels[active.state]
      ? active.state : task.status;
    const awaiting = step.needs.filter(id => flow.tasks[id].status !== "completed");
    const blocked = { readback: "原始记录或远端版本未确认", record: "缺少资源记录", permission: "当前动作未获授权" };
    const reason = awaiting.length ? "依赖 " + awaiting.join("、") :
      state === "blocked" ? blocked[task.reason] ?? "L" + task.level + " 验证未通过" : labels[state];
    const verification = task.level === undefined ? "未验证" :
      state === "completed" ? "L3 已通过" : "最近核对 L" + task.level;
    return { id: step.id, version: step.version ?? spec.version, status: state, reason, verification,
      level: task.level, repairs: task.repairs, supplements: task.supplements,
      next: next[status] ?? next[state] ?? "等待本地验证" };
  });
  workflowState(db, ctx);
  return { plan: spec.name, version: spec.version, status, tasks, occupied, limits: spec.resources,
    usage: flow.usage ?? null, calls: spec.calls, wakes: flow.wakes, deadline: spec.deadline };
}

export function describe(view) {
  const { plan, version, status, occupied: used, limits, usage, calls, tasks } = view;
  const count = role => usage?.[role]?.calls ?? "未知";
  return [
    plan + " v" + version + "  " + labels[status] + "  截止 " + new Date(view.deadline).toISOString(),
    ["开发", "审核", "窗口", "工作树"].map((name, i) => {
      const key = ["developer", "reviewer", "windows", "trees"][i];
      return name + " " + used[key] + "/" + (limits?.[key] ?? "未知");
    }).join("  ") + "  排队 " + used.queued,
    "最近记录的调用  协调员 " + count("coordinator") + "/" + calls + "  Worker " + count("worker") + "  唤醒 " + view.wakes,
    ...tasks.map(t => [t.id, labels[t.status], t.verification, t.reason === labels[t.status] ? "" : t.reason, t.next]
      .filter(Boolean).join(" ｜ ")),
  ].join("\n");
}
