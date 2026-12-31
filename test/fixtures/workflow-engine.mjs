import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Real subprocess and stream parsing, with no login, network, API calls or real sessions.
export function installEngine(home, agent) {
  const file = join(home, agent === "agy" ? "agy" : "dsh");
  writeFileSync(file, "#!" + process.execPath + "\n(" + fake.toString() + ")();", { mode: 0o700 });
}

function fake() {
  const fs = require("node:fs");
  const { HOME, FAULT, VERDICT, SESSION, PLAN_STEPS } = process.env;
  const agy = process.argv[1].endsWith("agy");
  const args = process.argv.slice(2);
  const resume = args.indexOf(agy ? "--conversation" : "--session-id");
  const prompt = fs.readFileSync(0, "utf8");
  const text = agy ? JSON.parse(prompt).message.content : prompt;
  const data = JSON.parse(text.split("\n").at(-1));
  const id = FAULT === "session" ? "invalid" : resume === -1 ? SESSION : args[resume + 1];
  const cwd = process.cwd();
  fs.appendFileSync(HOME + "/launches", JSON.stringify({ args, text, id }) + "\n");
  const send = value => console.log(JSON.stringify(value));
  const update = values => send({ event: "step_update",
    step_update: { conversation_id: id, state: "DONE", ...values } });
  const status = (phase, extra) => send({ type: "status", phase, turn: 1, ...extra });
  const reason = { kind: "completed" };
  if (agy) {
    send({ event: "init", conversation_id: id, init: { cwd, permission_mode: "request-review",
      model: FAULT === "model" ? "other" : args[args.indexOf("--model") + 1] } });
    update({ step_type: "user_input", step_index: 0 });
  } else {
    send({ type: "session", sessionId: id, cwd });
    status("turn_start");
    status("step_start", { step: 1 });
  }
  let answer;
  if (resume >= 0) {
    if (FAULT === "tool") {
      if (agy) update({ step_type: "tool", step_index: 1, tool_name: "read_file" });
      else send({ type: "tool_call", callId: "one", tool: "read", input: { file_path: "a" } });
    }
    const steps = PLAN_STEPS ? JSON.parse(PLAN_STEPS) : data.steps;
    answer = JSON.stringify({ steps, ...(FAULT === "extra" && { commit: true }) });
    if (FAULT === "duplicate") answer = '{"steps":[],' + answer.slice(1);
    if (FAULT === "upgrade") answer = answer.replace('"writer"', '"ungranted"');
  } else {
    const packet = fs.readFileSync(data.file, "utf8");
    const path = FAULT === "path" ? data.file + "2" : data.file;
    const lines = packet.split("\n");
    const output = FAULT === "changed" ? packet.slice(0, -2) : agy ? packet :
      "<path>" + path + "</path>\n<type>file</type>\n<content>\n" +
      lines.map((s, i) => (i + 1) + ": " + s).join("\n") +
      "\n\n(End of file - total " + lines.length + " lines)\n</content>";
    if (FAULT !== "missing") {
      if (agy) {
        const call = { step_type: "tool", step_index: 1, tool_name: "read_file" };
        const info = { name: "read_file", parameters: { Path: path } };
        update({ ...call, state: "ACTIVE", tool_info: info });
        update({ ...call, tool_info: { ...info, output } });
      } else {
        send({ type: "tool_call", callId: "one", tool: "read",
          input: { file_path: path, ...(FAULT === "slice" && { limit: 1 }) } });
        send({ type: "tool_result", callId: "one", status: "completed", result: output });
      }
    }
    answer = JSON.stringify({ result: "checked", tests: "unit", passed: true, verdict: VERDICT || "pass",
      candidate: FAULT === "candidate" ? "other" : JSON.parse(packet).pin.candidate });
  }
  if (agy) send({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: answer } });
  else {
    status("step_end", { step: 1 });
    status("turn_end", { reason });
    if (FAULT === "second") {
      status("turn_start", { turn: 2 });
      status("step_start", { turn: 2, step: 1 });
      status("step_end", { turn: 2, step: 1 });
      status("turn_end", { turn: 2, reason });
    }
    send({ type: "final", sessionId: id, reason, text: answer });
  }
  if (FAULT === "exit") process.exitCode = 1;
}
