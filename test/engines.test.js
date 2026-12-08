import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseStreamLine, buildClaudeArgs, buildCodexArgs, createCodexParser,
  buildAntigravityArgs, createAntigravityParser, antigravityAllowRules, antigravityModeFromLog, createEngines, SKIPPED,
} from "../server/engines.js";
import { loadConfig, DEFAULT_ALLOWED_TOOLS } from "../server/config.js";

test("stream-json lines become short UI events", () => {
  assert.deepEqual(parseStreamLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "opus" })),
    [{ kind: "session", sessionId: "s1", model: "opus" }]);
  const assistant = parseStreamLine(JSON.stringify({ type: "assistant", message: { content: [
    { type: "text", text: " Đang sửa " },
    { type: "tool_use", name: "Bash", input: { command: "node scripts/check-x.cjs" } },
    { type: "tool_use", name: "Edit", input: { file_path: "/repo/a.js" } },
    { type: "thinking", thinking: "hidden" },
  ] } }));
  assert.deepEqual(assistant, [
    { kind: "text", text: "Đang sửa" },
    { kind: "tool", name: "Bash", text: "node scripts/check-x.cjs" },
    { kind: "tool", name: "Edit", text: "/repo/a.js" },
  ]);
  const errors = parseStreamLine(JSON.stringify({ type: "user", message: { content: [
    { type: "tool_result", is_error: true, content: "denied" }, { type: "tool_result", content: "ok" },
  ] } }));
  assert.deepEqual(errors, [{ kind: "tool-error", text: "denied" }]);
  const [result] = parseStreamLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Xong", session_id: "s1", total_cost_usd: 0.12, num_turns: 9 }));
  assert.equal(result.kind, "result");
  assert.equal(result.isError, false);
  assert.equal(result.costUsd, 0.12);
  assert.deepEqual(parseStreamLine(""), []);
  assert.equal(parseStreamLine("not json")[0].kind, "raw");
});

test("claude arguments: headless stream, resume, extra dirs, allowed tools last", () => {
  const args = buildClaudeArgs({ permissionMode: "auto", model: "opus", effort: "high", maxBudgetUsd: 3, allowedTools: ["Read", "Bash(node:*)"] },
    { resume: "s1", addDirs: ["/skill", "/work"] });
  assert.deepEqual(args.slice(0, 4), ["-p", "--output-format", "stream-json", "--verbose"]);
  for (const [flag, value] of [["--permission-mode", "auto"], ["--model", "opus"], ["--effort", "high"], ["--max-budget-usd", "3"], ["--resume", "s1"]]) {
    assert.equal(args[args.indexOf(flag) + 1], value, flag);
  }
  assert.deepEqual(args.slice(args.indexOf("--add-dir")), ["--add-dir", "/skill", "--add-dir", "/work", "--allowedTools", "Read", "Bash(node:*)"]);
  assert.ok(!buildClaudeArgs({}).includes("--resume"));
});

const lines = msgs => msgs.map(m => JSON.stringify(m));

test("claude permission requests: asked of the host, or not at all with full access", () => {
  const ask = { permissionMode: "auto", allowedTools: ["Read"] };
  const asking = buildClaudeArgs(ask);
  assert.equal(asking[asking.indexOf("--permission-mode") + 1], "auto");
  assert.equal(asking[asking.indexOf("--input-format") + 1], "stream-json");
  assert.ok(asking.includes("--permission-prompt-tool=stdio"));
  assert.ok(!asking.includes("--dangerously-skip-permissions"));
  const quiet = buildClaudeArgs({ ...ask, ask: false });
  assert.ok(!quiet.includes("--input-format") && !quiet.includes("--permission-prompt-tool=stdio"));
  assert.equal(quiet[quiet.indexOf("--permission-mode") + 1], "auto");
  const full = buildClaudeArgs(ask, { fullAccess: true });
  assert.ok(full.includes("--dangerously-skip-permissions"));
  for (const flag of ["--permission-mode", "--input-format", "--permission-prompt-tool=stdio"]) assert.ok(!full.includes(flag), flag);

  const request = parseStreamLine(JSON.stringify({ type: "control_request", request_id: "r1", request: {
    subtype: "can_use_tool", tool_name: "Bash", display_name: "Bash", input: { command: "npm run build", description: "Build" },
    decision_reason: "\u001b[1mneeds\u001b[0m a person", tool_use_id: "t1" } }));
  assert.deepEqual(request, [{ kind: "approval", requestId: "r1", tool: "Bash", input: { command: "npm run build", description: "Build" }, text: "npm run build", reason: "needs a person" }]);
  const [edit] = parseStreamLine(JSON.stringify({ type: "control_request", request_id: 7, request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/repo/a.js", content: "x" } } }));
  assert.deepEqual([edit.requestId, edit.tool, edit.text, edit.reason], ["7", "Write", "/repo/a.js", ""]);
  assert.deepEqual(parseStreamLine(JSON.stringify({ type: "control_cancel_request", request_id: "r1" })), [{ kind: "approval-cancel", requestId: "r1" }]);
  assert.deepEqual(parseStreamLine(JSON.stringify({ type: "control_request", request_id: "r2", request: { subtype: "hook_callback" } })),
    [{ kind: "control", requestId: "r2", subtype: "hook_callback" }]);
});

test("full access: codex without sandbox or approvals, agy without permission checks", () => {
  const codex = buildCodexArgs({ sandbox: "workspace-write" }, { writableDirs: ["/work"], fullAccess: true });
  assert.ok(codex.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!codex.some(a => a.startsWith("sandbox_")));
  const resumed = buildCodexArgs({}, { resume: "t1", fullAccess: true });
  assert.deepEqual(resumed.slice(0, 2), ["exec", "resume"]);
  assert.ok(resumed.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.deepEqual(resumed.slice(-2), ["t1", "-"]);
  assert.ok(buildAntigravityArgs({ mode: "auto" }, { prompt: "p", fullAccess: true }).includes("--dangerously-skip-permissions"));
  assert.ok(!buildAntigravityArgs({ mode: "auto" }, { prompt: "p" }).includes("--dangerously-skip-permissions"));
});

test("a permission request is answered once: by the handler, or refused when there is none", async () => {
  const cfg = loadConfig({ settingsFile: path.join(os.tmpdir(), "bugzilla-fixer-none.json") });
  const engines = createEngines(cfg);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "bugzilla-fixer-engine-"));
  const prepare = () => {
    fs.writeFileSync(path.join(work, "plan.json"), JSON.stringify({ bugs: { 1: { action: "" } } }));
    fs.writeFileSync(path.join(work, "mock-ask"), "npm test");
  };
  try {
    prepare();
    const seen = [];
    const events = [];
    const res = await engines.run("mock", { cwd: work, workDir: work, prompt: `work dir: ${work}`, onEvent: e => events.push(e.kind),
      onApproval: (request, answer) => { seen.push(request.text); assert.equal(answer(true), true); assert.equal(answer(false), false, "only the first answer counts"); } });
    assert.equal(res.code, 0);
    assert.deepEqual(seen, ["npm test"]);
    assert.ok(!events.includes("approval"), "requests go to onApproval, not to the log");
    assert.ok(events.includes("result"));
    prepare();
    await engines.run("mock", { cwd: work, workDir: work, prompt: `work dir: ${work}` });
    assert.equal(fs.readFileSync(path.join(work, "mock-approvals.txt"), "utf8"), "allow\ndeny\n");
    assert.match(SKIPPED, /skipped/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});


test("codex arguments: exec --json, sandbox via -c, resume id, prompt on stdin", () => {
  const args = buildCodexArgs({ model: "gpt-5", effort: "max", sandbox: "workspace-write" }, { writableDirs: ["/work"] });
  assert.deepEqual(args.slice(0, 3), ["exec", "--json", "--skip-git-repo-check"]);
  assert.equal(args[args.indexOf("--model") + 1], "gpt-5");
  assert.ok(args.includes('model_reasoning_effort="max"'), "efforts listed by model/list pass through");
  assert.ok(!buildCodexArgs({ effort: 'x" -c y' }).some(a => a.includes("model_reasoning_effort")));
  assert.ok(args.includes('sandbox_mode="workspace-write"'));
  assert.ok(args.includes('sandbox_workspace_write.writable_roots=["/work"]'));
  assert.equal(args.at(-1), "-");
  const resumed = buildCodexArgs({}, { resume: "t1" });
  assert.deepEqual(resumed.slice(0, 2), ["exec", "resume"]);
  assert.deepEqual(resumed.slice(-2), ["t1", "-"]);
});

test("codex --json events become UI events", () => {
  const parse = createCodexParser();
  const events = lines([
    { type: "thread.started", thread_id: "t1" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "Đang đọc digest\n" } },
    { type: "item.started", item: { type: "command_execution", command: "/bin/zsh -lc 'rg foo src'", status: "in_progress" } },
    { type: "item.completed", item: { type: "command_execution", command: "/bin/zsh -lc 'rg foo src'", aggregated_output: "", exit_code: 1 } },
    { type: "item.completed", item: { type: "file_change", changes: [{ path: "/repo/a.js", kind: "update" }] } },
    { type: "item.completed", item: { type: "reasoning", text: "hidden" } },
    { type: "item.completed", item: { type: "agent_message", text: "Tóm tắt" } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } },
  ]).flatMap(parse);
  assert.deepEqual(events.map(e => e.kind), ["session", "text", "tool", "tool-error", "tool", "text", "result"]);
  assert.equal(events[2].text, "rg foo src");
  assert.match(events[3].text, /^exit 1: rg foo src/);
  assert.equal(events[4].text, "update /repo/a.js");
  assert.deepEqual(events.at(-1), { kind: "result", isError: false, subtype: "success", text: "Tóm tắt", sessionId: "t1", tokens: 1050 });
  const [failed] = createCodexParser()(JSON.stringify({ type: "turn.failed", error: { message: "quota" } }));
  assert.equal(failed.isError, true);
  assert.equal(failed.text, "quota");
});

test("antigravity arguments: stream-json, conversation, dirs, allow rules, prompt as --print=", () => {
  assert.deepEqual(antigravityAllowRules({ allowedTools: ["Read", "Bash(python3:*)", "Bash(git status:*)", "Bash(ls)"] }),
    ["command(python3)", "command(git status)", "command(ls)"]);
  assert.deepEqual(antigravityAllowRules({ allowedTools: ["Bash(ls:*)"], allow: ["command(npm run build)", "command(ls)"] }),
    ["command(ls)", "command(npm run build)"], "allow adds to the allowedTools rules");
  const defaults = antigravityAllowRules({ allowedTools: DEFAULT_ALLOWED_TOOLS });
  for (const glue of ["cd", "echo", "sort", "git show"]) assert.ok(defaults.includes(`command(${glue})`), glue);
  const args = buildAntigravityArgs({ mode: "accept-edits", model: "m", effort: "high", allowedTools: ["Bash(node:*)"] },
    { resume: "c1", addDirs: ["/skill", "/work"], prompt: "- fix bugs" });
  for (const [flag, value] of [["--output-format", "stream-json"], ["--mode", "accept-edits"], ["--model", "m"], ["--effort", "high"], ["--conversation", "c1"]]) {
    assert.equal(args[args.indexOf(flag) + 1], value, flag);
  }
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "--add-dir"), ["/skill", "/work"]);
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), { permissions: { allow: ["command(node)"] } });
  assert.equal(args.at(-1), "--print=- fix bugs");
  assert.ok(!buildAntigravityArgs({}, { prompt: "x" }).includes("--conversation"));
  // auto rides in the settings (no --mode, which agy checks before signing in); the writable dirs
  // stay writable even where the account falls back to agy's default mode.
  const auto = buildAntigravityArgs({ mode: "auto", allowedTools: ["Bash(node:*)"] },
    { prompt: "p", writableDirs: ["/repo", "/work"], logFile: "/work/agy-1.log" });
  assert.ok(!auto.includes("--mode"));
  assert.equal(auto[auto.indexOf("--log-file") + 1], "/work/agy-1.log");
  assert.deepEqual(JSON.parse(auto[auto.indexOf("--settings") + 1]),
    { agentMode: "auto", permissions: { allow: ["command(node)", "write_file(/repo)", "write_file(/work)"] } });
});

test("antigravity: the mode agy settled on comes from its CLI log", () => {
  assert.equal(antigravityModeFromLog("I1126 manager.go] SetCycleMode called: auto\nI1126 monitoring.go:476] [Sonar] Resolved active tags: [jetski_mode_auto policy_guardian sonar_skip_tags]"), "auto");
  assert.equal(antigravityModeFromLog("W printmode.go] continuing in the default mode\nI [Sonar] Resolved active tags: [jetski_mode_default policy_guardian]"), "default");
  assert.equal(antigravityModeFromLog("a log that does not say"), null);
});

test("antigravity stream-json events become UI events", () => {
  const parse = createAntigravityParser();
  const step = s => ({ event: "step_update", step_update: { conversation_id: "c1", ...s } });
  const events = lines([
    { event: "init", conversation_id: "c1", init: { cwd: "/repo", tools: [] } },
    step({ step_index: 0, state: "DONE", step_type: "user_input" }),
    step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Đang " }),
    step({ step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "sửa\n" }),
    step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "node check.js" } } }),
    step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "node check.js" } } }),
    step({ step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { parameters: { Path: "/repo/a.js" } } }),
    step({ step_index: 3, state: "ERROR", step_type: "tool", tool_name: "write_file", tool_info: { error: { message: "denied" } } }),
    { event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "Xong\n", duration_seconds: 2.5, num_turns: 3,
      usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 5 } } },
  ]).flatMap(parse);
  assert.deepEqual(events.map(e => e.kind), ["session", "text", "tool", "tool", "tool-error", "result"]);
  assert.equal(events[0].sessionId, "c1");
  assert.equal(events[1].text, "Đang sửa");
  assert.deepEqual(events[2], { kind: "tool", name: "run_command", text: "node check.js" });
  assert.equal(events[3].text, "/repo/a.js");
  assert.equal(events[4].text, "write_file: denied");
  assert.deepEqual(events.at(-1), { kind: "result", isError: false, subtype: "success", text: "Xong\n", sessionId: "c1", durationMs: 2500, turns: 3, tokens: 115 });
});

test("antigravity: a command refused in headless mode fails the turn, naming the command", () => {
  // As agy 1.5 words it: the turn ends at the refusal, and the result still says SUCCESS.
  const cmd = 'cd /repo && grep -n "A\\|B" a.ts && echo "--- X ---" && find src -type f | sort';
  const tool = (state, info) => ({ event: "step_update", step_update: { step_index: 15, state, step_type: "tool", tool_name: "run_command", tool_info: info } });
  const events = lines([
    { event: "init", conversation_id: "c2" },
    tool("ACTIVE", { parameters: { CommandLine: cmd } }),
    tool("ERROR", { error: { message: `permission check failed for unsandboxed ${JSON.stringify(cmd)}: user denied permission to run command:\n${cmd}\n`
      + "Do not attempt to circumvent this denial by rephrasing the command. Proceed without performing this action." } }),
    { event: "result", result: { conversation_id: "c2", status: "SUCCESS", response: "", denied_actions: [{ display_name: "Bash" }] } },
  ]).flatMap(createAntigravityParser());
  assert.deepEqual(events.map(e => e.kind), ["session", "tool", "tool-error", "tool-error", "result"]);
  assert.match(events[3].text, /Bị từ chối.*Bash/);
  const result = events.at(-1);
  assert.deepEqual([result.isError, result.subtype, result.denied, result.sessionId], [true, "denied", cmd, "c2"]);
  // Without a readable tool error, the result still fails and names what agy listed.
  const [, bare] = lines([{ event: "result", result: { status: "SUCCESS", response: "Đã xem", denied_actions: [{ display_name: "ReadFile" }] } }])
    .flatMap(createAntigravityParser());
  assert.deepEqual([bare.isError, bare.subtype, bare.denied, bare.text], [true, "denied", "ReadFile", "Đã xem"]);
});

test("engine commands: codex writes only to the work dir, antigravity gets the prompt as an argument", () => {
  const cfg = loadConfig({ engines: { codex: { bin: "codex" }, antigravity: { bin: "agy" } } });
  const engines = createEngines(cfg);
  const codex = engines.command("codex", { workDir: "/w", addDirs: ["/skill", "/w"], prompt: "p" });
  assert.equal(codex.stdin, true);
  assert.ok(codex.args.includes('sandbox_workspace_write.writable_roots=["/w"]'));
  const agy = engines.command("antigravity", { cwd: "/repo", workDir: "/w", addDirs: ["/skill", "/w"], prompt: "p" });
  assert.equal(agy.stdin, false);
  assert.equal(agy.args.at(-1), "--print=p");
  const settings = JSON.parse(agy.args[agy.args.indexOf("--settings") + 1]);
  assert.equal(settings.agentMode, "auto");
  for (const rule of ["command(python3)", "write_file(/repo)", "write_file(/w)"]) assert.ok(settings.permissions.allow.includes(rule), rule);
  assert.match(agy.logFile, /^[\\/]w[\\/]agy-\d+\.log$/);
  // Claude: the user's `allow` rules come on top of allowedTools.
  const own = createEngines({ ...cfg, engines: { ...cfg.engines, claude: { ...cfg.engines.claude, allowedTools: ["Read"], allow: ["Bash(npm run build:*)", "Read"] } } });
  const tools = own.command("claude", { workDir: "/w", prompt: "p" }).args;
  assert.deepEqual(tools.slice(tools.indexOf("--allowedTools") + 1), ["Read", "Bash(npm run build:*)"]);
  assert.equal(agy.args[agy.args.indexOf("--log-file") + 1], agy.logFile);
});
