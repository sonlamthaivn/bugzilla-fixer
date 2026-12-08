#!/usr/bin/env node
// Stand-in agent for trying the UI and for tests: reads the prompt on stdin, edits plan.json the way
// the real agent would, and prints Claude Code's stream-json events. It changes no code.
//   round 1: first bug in plan.json -> "ask", second -> "needinfo", the rest -> "fixed"
//   answers: every "- Bug <id>" line in the prompt -> "fixed"
//   <work dir>/mock-limit-once exists: decide the first bug only, then stop like Claude Code does
//   when the usage limit is hit (the file is removed, so the next turn works).
//   <work dir>/mock-attach exists: round 1's "fixed" bugs list the file it names in "attachments", as
//   an agent misled by a bug report could (the server must never send it).
//   <work dir>/mock-ask exists: before deciding, ask permission to run the command it holds, the way
//   Claude Code asks its host, and wait for the answer (once; the file is removed). Answers go to
//   mock-approvals.txt: allow, deny, "full" (full access: nothing asked) or "refused" (no host).
//   <work dir>/mock-deny holds "<n> <command>": the next n turns end on that command refused, the way
//   agy ends a turn it could not get an approval for.
// Flags as Claude's: --input-format stream-json (the prompt and the answers come as JSON lines),
// --dangerously-skip-permissions (full access). Each prompt is appended to <work dir>/mock-prompts.txt.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const argv = process.argv.slice(2);
const streaming = argv.includes("--input-format") && argv[argv.indexOf("--input-format") + 1] === "stream-json";
const fullAccess = argv.includes("--dangerously-skip-permissions");
const emit = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const say = text => emit({ type: "assistant", message: { content: [{ type: "text", text }] } });

// The prompt, and in stream mode a way to read the host's answers.
let prompt, lines = null, input = null;
if (streaming) {
  input = readline.createInterface({ input: process.stdin });
  lines = input[Symbol.asyncIterator]();
  const first = await lines.next();
  const content = first.done ? "" : JSON.parse(first.value).message.content;
  prompt = typeof content === "string" ? content : content.map(c => c.text || "").join("");
} else {
  prompt = fs.readFileSync(0, "utf8");
}
async function askHost(tool, toolInput) {
  const id = "req-" + Math.random().toString(16).slice(2, 10);
  emit({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, display_name: tool, input: toolInput, tool_use_id: "toolu-" + id, decision_reason: "mock: needs approval" } });
  for (;;) {
    const next = await lines.next();
    if (next.done) return null;
    const msg = JSON.parse(next.value);
    if (msg.type === "control_response" && msg.response && msg.response.request_id === id) return msg.response.response || null;
  }
}

const workDir = (process.env.MOCK_WORK_DIR || (prompt.match(/work dir: (.+)/i) || [])[1]).trim();
const sessionId = "mock-" + Math.random().toString(16).slice(2, 10);
const file = name => path.join(workDir, name);
const finish = () => { if (input) input.close(); };

emit({ type: "system", subtype: "init", session_id: sessionId, model: "mock" });
fs.appendFileSync(file("mock-prompts.txt"), prompt + "\n----\n"); // what tests check
fs.appendFileSync(file("mock-args.txt"), (argv.join(" ") || "-") + "\n");
const planPath = file("plan.json");
const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: file("digest.md") } }] } });

const ids = Object.keys(plan.bugs);
const limitFlag = file("mock-limit-once");
const denyFlag = file("mock-deny");
const askFlag = file("mock-ask");
if (fs.existsSync(denyFlag)) {
  const [count, ...words] = fs.readFileSync(denyFlag, "utf8").trim().split(/\s+/);
  const command = words.join(" ") || "npm run build";
  if (Number(count) > 1) fs.writeFileSync(denyFlag, `${Number(count) - 1} ${command}`); else fs.rmSync(denyFlag);
  emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
  emit({ type: "result", subtype: "denied", is_error: true, result: "", denied: command, session_id: sessionId, total_cost_usd: 0, duration_ms: 5, num_turns: 1 });
  finish();
} else if (fs.existsSync(limitFlag)) {
  fs.rmSync(limitFlag);
  if (ids[0]) plan.bugs[ids[0]] = { ...plan.bugs[ids[0]], action: "fixed", comment: "Đã sửa (mock, trước khi hết lượt)." };
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
  say(`Đã sửa bug ${ids[0]}, đang xem tiếp các bug còn lại.`);
  emit({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1794420000", session_id: sessionId, total_cost_usd: 0.01, duration_ms: 5, num_turns: 3 });
  process.exitCode = 1; // not process.exit(): stdout to a pipe is written asynchronously on macOS
  finish();
} else {
  if (fs.existsSync(askFlag)) {
    const command = fs.readFileSync(askFlag, "utf8").trim() || "npm run build";
    fs.rmSync(askFlag);
    let answer = fullAccess ? "full" : "refused";
    if (streaming && !fullAccess) {
      const response = await askHost("Bash", { command, description: "Build the game" });
      answer = response && response.behavior === "allow" ? "allow" : "deny";
    }
    fs.appendFileSync(file("mock-approvals.txt"), answer + "\n");
    if (answer === "allow" || answer === "full") emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
    else say(`Không chạy được ${command}: bỏ qua bước này.`);
  }
  if (/ANSWERS/.test(prompt)) {
    const answered = [...prompt.matchAll(/- Bug (\d+)/g)].map(m => m[1]);
    for (const id of answered) {
      plan.bugs[id] = { ...plan.bugs[id], action: "fixed", comment: "Đã sửa theo thông tin bổ sung (mock).", question: "" };
    }
    say(`Đã xử lý câu trả lời cho ${answered.length} bug.`);
  } else {
    const attachFlag = file("mock-attach");
    const attach = fs.existsSync(attachFlag) ? { attachments: [fs.readFileSync(attachFlag, "utf8").trim()] } : {};
    ids.forEach((id, i) => {
      if (i === 0) plan.bugs[id] = { ...plan.bugs[id], action: "ask", question: "Mock: giữ hay bỏ avatar ở thanh trên? Đề xuất: giữ." };
      else if (i === 1) plan.bugs[id] = { ...plan.bugs[id], action: "needinfo", comment: "Cần thêm thông tin: bạn gửi giúp video tái hiện (mock).", question: "Mock: chưa rõ màn nào bị lỗi." };
      else plan.bugs[id] = { ...plan.bugs[id], action: "fixed", comment: "Đã sửa (mock).", ...attach };
    });
    emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "node scripts/check-example.cjs" } }] } });
    say(`Mock đã triage ${ids.length} bug.`);
  }
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
  emit({ type: "result", subtype: "success", is_error: false, result: "Tóm tắt (mock): đã cập nhật plan.json.", session_id: sessionId, total_cost_usd: 0, duration_ms: 5, num_turns: 1 });
  finish();
}
