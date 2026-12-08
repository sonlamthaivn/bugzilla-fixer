#!/usr/bin/env node
// Stand-in agent for trying the UI and for tests: reads the prompt on stdin, edits plan.json the way
// the real agent would, and prints Claude Code's stream-json events. It changes no code.
//   round 1: first bug in plan.json -> "ask", second -> "needinfo", the rest -> "fixed"
//   answers: every "- Bug <id>" line in the prompt -> "fixed"
//   <work dir>/mock-limit-once exists: decide the first bug only, then stop like Claude Code does
//   when the usage limit is hit (the file is removed, so the next turn works).
//   <work dir>/mock-attach exists: round 1's "fixed" bugs list the file it names in "attachments", as
//   an agent misled by a bug report could (the server must never send it).
// Each prompt is appended to <work dir>/mock-prompts.txt.
import fs from "node:fs";
import path from "node:path";

const prompt = fs.readFileSync(0, "utf8");
const workDir = process.env.MOCK_WORK_DIR || (prompt.match(/work dir: (.+)/i) || [])[1];
const sessionId = "mock-" + Math.random().toString(16).slice(2, 10);
const emit = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const say = text => emit({ type: "assistant", message: { content: [{ type: "text", text }] } });

emit({ type: "system", subtype: "init", session_id: sessionId, model: "mock" });
fs.appendFileSync(path.join(workDir.trim(), "mock-prompts.txt"), prompt + "\n----\n"); // what tests check
const planPath = path.join(workDir.trim(), "plan.json");
const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: path.join(workDir.trim(), "digest.md") } }] } });

const ids = Object.keys(plan.bugs);
const limitFlag = path.join(workDir.trim(), "mock-limit-once");
if (fs.existsSync(limitFlag)) {
  fs.rmSync(limitFlag);
  if (ids[0]) plan.bugs[ids[0]] = { ...plan.bugs[ids[0]], action: "fixed", comment: "Đã sửa (mock, trước khi hết lượt)." };
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
  say(`Đã sửa bug ${ids[0]}, đang xem tiếp các bug còn lại.`);
  emit({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1794420000", session_id: sessionId, total_cost_usd: 0.01, duration_ms: 5, num_turns: 3 });
  process.exitCode = 1; // not process.exit(): stdout to a pipe is written asynchronously on macOS
} else if (/ANSWERS/.test(prompt)) {
  const answered = [...prompt.matchAll(/- Bug (\d+)/g)].map(m => m[1]);
  for (const id of answered) {
    plan.bugs[id] = { ...plan.bugs[id], action: "fixed", comment: "Đã sửa theo thông tin bổ sung (mock).", question: "" };
  }
  say(`Đã xử lý câu trả lời cho ${answered.length} bug.`);
} else {
  const attachFlag = path.join(workDir.trim(), "mock-attach");
  const attach = fs.existsSync(attachFlag) ? { attachments: [fs.readFileSync(attachFlag, "utf8").trim()] } : {};
  ids.forEach((id, i) => {
    if (i === 0) plan.bugs[id] = { ...plan.bugs[id], action: "ask", question: "Mock: giữ hay bỏ avatar ở thanh trên? Đề xuất: giữ." };
    else if (i === 1) plan.bugs[id] = { ...plan.bugs[id], action: "needinfo", comment: "Cần thêm thông tin: bạn gửi giúp video tái hiện (mock).", question: "Mock: chưa rõ màn nào bị lỗi." };
    else plan.bugs[id] = { ...plan.bugs[id], action: "fixed", comment: "Đã sửa (mock).", ...attach };
  });
  emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "node scripts/check-example.cjs" } }] } });
  say(`Mock đã triage ${ids.length} bug.`);
}
if (!process.exitCode) {
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
  emit({ type: "result", subtype: "success", is_error: false, result: "Tóm tắt (mock): đã cập nhật plan.json.", session_id: sessionId, total_cost_usd: 0, duration_ms: 5, num_turns: 1 });
}
