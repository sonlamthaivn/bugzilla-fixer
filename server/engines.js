// Runs a coding agent headlessly and turns its JSON event stream into short log events.
//   claude:      Claude Code, `claude -p --output-format stream-json` (`--resume`); the prompt goes on
//                stdin as a stream-json message, and stdin stays open for the answers to its
//                permission requests (`--permission-prompt-tool=stdio`, as the Agent SDK does)
//   codex:       Codex CLI, `codex exec --json` (prompt on stdin, `exec resume <id>`)
//   antigravity: Antigravity CLI, `agy --output-format stream-json --print=<prompt>` (`--conversation`)
//   mock:        tools/mock-agent.js, speaks Claude's protocol so the UI and tests run without tokens.
// Every parser yields the same event kinds: session, text, tool, tool-error, result, raw; Claude's also
// approval (a permission request), approval-cancel and control (another request, refused).
// fullAccess (a run's "Toàn quyền"): no sandbox and no permission checks, in each CLI's own words.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { findOnPath, spawnCommand } from "./command.js";

function shorten(text, max = 180) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function toolSummary(name, input = {}) {
  if (input.command) return shorten(input.command);
  if (input.file_path) return input.file_path;
  if (input.pattern) return `${input.pattern}${input.path ? " in " + input.path : ""}`;
  if (input.skill) return input.skill;
  if (input.description) return shorten(input.description);
  return "";
}

function parseJson(line) {
  try { return { msg: JSON.parse(line) }; } catch { return { raw: line.trim() ? [{ kind: "raw", text: shorten(line, 300) }] : [] }; }
}

const sumTokens = (...values) => values.reduce((n, v) => n + (Number(v) || 0), 0);
const stripAnsi = text => String(text || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

// What a permission request is about, in full for the user to judge: the command, the file, the URL,
// else the input as JSON.
function requestDetail(input = {}) {
  const text = input.command || input.file_path || input.notebook_path || input.url || input.path || input.pattern
    || (Object.keys(input).length ? JSON.stringify(input, null, 1) : "");
  const s = stripAnsi(text).trim();
  return s.length > 4000 ? s.slice(0, 3999) + "…" : s;
}

// ---- Claude Code ------------------------------------------------------------------------------

// One stream-json line -> zero or more UI events.
export function parseStreamLine(line) {
  const { msg, raw } = parseJson(line);
  if (!msg) return raw;
  // Claude asks its host before a call its permission mode leaves to a person.
  if (msg.type === "control_request" && msg.request) {
    const r = msg.request;
    if (r.subtype !== "can_use_tool") return [{ kind: "control", requestId: msg.request_id, subtype: r.subtype }];
    return [{
      kind: "approval", requestId: String(msg.request_id), tool: r.display_name || r.tool_name, input: r.input || {},
      text: requestDetail(r.input) || stripAnsi(r.description), reason: shorten(stripAnsi(r.decision_reason || r.title || ""), 300),
    }];
  }
  if (msg.type === "control_cancel_request") return [{ kind: "approval-cancel", requestId: String(msg.request_id) }];
  if (msg.type === "system" && msg.subtype === "init") {
    return [{ kind: "session", sessionId: msg.session_id, model: msg.model }];
  }
  if (msg.type === "assistant" && msg.message && Array.isArray(msg.message.content)) {
    const events = [];
    for (const block of msg.message.content) {
      if (block.type === "text" && block.text.trim()) events.push({ kind: "text", text: block.text.trim() });
      else if (block.type === "tool_use") events.push({ kind: "tool", name: block.name, text: toolSummary(block.name, block.input) });
    }
    return events;
  }
  if (msg.type === "user" && msg.message && Array.isArray(msg.message.content)) {
    return msg.message.content
      .filter(block => block.type === "tool_result" && block.is_error)
      .map(block => ({ kind: "tool-error", text: shorten(Array.isArray(block.content) ? block.content.map(c => c.text || "").join(" ") : block.content, 240) }));
  }
  if (msg.type === "result") {
    return [{
      kind: "result",
      isError: Boolean(msg.is_error) || msg.subtype !== "success",
      subtype: msg.subtype,
      text: msg.result || "",
      sessionId: msg.session_id,
      costUsd: msg.total_cost_usd,
      durationMs: msg.duration_ms,
      turns: msg.num_turns,
      ...(msg.denied ? { denied: msg.denied } : {}), // the mock's stand-in for a command agy refused
    }];
  }
  return [];
}

// ask: the host answers Claude's permission requests (stream-json on stdin both ways); without it,
// whatever would need a person is refused at once. fullAccess: no permission checks at all.
export const claudeAsks = (engine, fullAccess) => !fullAccess && engine.ask !== false;

export function buildClaudeArgs(engine, { resume, addDirs = [], fullAccess = false } = {}) {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (fullAccess) args.push("--dangerously-skip-permissions");
  else if (engine.permissionMode) args.push("--permission-mode", engine.permissionMode);
  if (claudeAsks(engine, fullAccess)) args.push("--input-format", "stream-json", "--permission-prompt-tool=stdio");
  if (engine.model) args.push("--model", engine.model);
  if (engine.effort) args.push("--effort", engine.effort);
  if (engine.maxBudgetUsd) args.push("--max-budget-usd", String(engine.maxBudgetUsd));
  if (resume) args.push("--resume", resume);
  for (const dir of addDirs) args.push("--add-dir", dir);
  // Variadic list last, so it cannot swallow other arguments; the prompt arrives on stdin. `allow`:
  // the user's own rules, added to allowedTools rather than replacing it.
  const tools = [...new Set([...(engine.allowedTools || []), ...(engine.allow || [])])];
  if (tools.length) args.push("--allowedTools", ...tools);
  return args;
}

// ---- Codex ------------------------------------------------------------------------------------

// Codex lists the efforts of each model itself (model/list: low … max, ultra): pass the choice as is.
const EFFORT_WORD = /^[a-z]+$/;

// `codex exec resume` takes no --add-dir/--sandbox, so both cases use -c overrides.
// writable roots: the work dir (plan.json); the repo is the cwd, already writable.
// `codex exec` cannot ask anyone: a command the sandbox stops just fails, and Codex goes on.
export function buildCodexArgs(engine, { resume, writableDirs = [], fullAccess = false } = {}) {
  const args = ["exec"];
  if (resume) args.push("resume");
  args.push("--json", "--skip-git-repo-check");
  if (engine.model) args.push("--model", engine.model);
  if (engine.effort && EFFORT_WORD.test(engine.effort)) args.push("-c", `model_reasoning_effort="${engine.effort}"`);
  if (fullAccess) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    const sandbox = engine.sandbox || "workspace-write";
    args.push("-c", `sandbox_mode="${sandbox}"`);
    if (sandbox === "workspace-write" && writableDirs.length) {
      args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(writableDirs)}`);
    }
  }
  for (const extra of engine.extraArgs || []) args.push(extra);
  if (resume) args.push(resume);
  args.push("-"); // prompt on stdin
  return args;
}

const stripShell = cmd => String(cmd || "").replace(/^\/bin\/(?:ba|z)?sh -lc /, "").replace(/^(['"])([\s\S]*)\1$/, "$2");

export function createCodexParser() {
  let threadId = null, lastText = "";
  return line => {
    const { msg, raw } = parseJson(line);
    if (!msg) return raw;
    const item = msg.item || {};
    switch (msg.type) {
      case "thread.started":
        threadId = msg.thread_id;
        return [{ kind: "session", sessionId: msg.thread_id }];
      case "item.started":
        if (item.type === "command_execution") return [{ kind: "tool", name: "shell", text: shorten(stripShell(item.command)) }];
        if (item.type === "mcp_tool_call") return [{ kind: "tool", name: `${item.server}.${item.tool}`, text: "" }];
        if (item.type === "web_search") return [{ kind: "tool", name: "web_search", text: shorten(item.query) }];
        return [];
      case "item.completed":
        if (item.type === "agent_message" && String(item.text || "").trim()) {
          lastText = item.text.trim();
          return [{ kind: "text", text: lastText }];
        }
        if (item.type === "command_execution" && item.exit_code !== 0 && item.exit_code != null) {
          return [{ kind: "tool-error", text: shorten(`exit ${item.exit_code}: ${stripShell(item.command)} · ${item.aggregated_output || ""}`, 240) }];
        }
        if (item.type === "file_change") {
          return [{ kind: "tool", name: "edit", text: shorten((item.changes || []).map(c => `${c.kind || ""} ${c.path}`.trim()).join(", ")) }];
        }
        if (item.type === "error") return [{ kind: "tool-error", text: shorten(item.message, 240) }];
        return [];
      case "error":
        return [{ kind: "tool-error", text: shorten(msg.message, 240) }];
      case "turn.completed": {
        const u = msg.usage || {};
        return [{ kind: "result", isError: false, subtype: "success", text: lastText, sessionId: threadId,
          tokens: sumTokens(u.input_tokens, u.output_tokens) }];
      }
      case "turn.failed":
        return [{ kind: "result", isError: true, subtype: "error", text: (msg.error && msg.error.message) || lastText, sessionId: threadId }];
      default:
        return [];
    }
  };
}

// ---- Antigravity ------------------------------------------------------------------------------

// Shell commands need allow rules in headless mode: map Claude's "Bash(x:*)" entries to "command(x)",
// plus the engine's own `allow` rules (added to those, not instead of them).
export function antigravityAllowRules(engine) {
  const rules = (engine.allowedTools || [])
    .map(t => /^Bash\((.+?)(?::\*)?\)$/.exec(t))
    .filter(Boolean)
    .map(m => `command(${m[1]})`);
  return [...new Set([...rules, ...(engine.allow || [])])];
}

// Mode auto goes in as the session's agentMode setting: agy checks `--mode auto` before it has signed
// in and then warns "not available for this account" even where auto runs. An account without auto
// gets agy's default mode, which asks before every file write, and a headless run cannot ask: so the
// writable dirs (the repo, the work dir) are pre-approved with write_file rules, whatever the mode.
export function buildAntigravityArgs(engine, { resume, addDirs = [], prompt = "", writableDirs = [], logFile = "", fullAccess = false } = {}) {
  const args = ["--output-format", "stream-json"];
  const auto = engine.mode === "auto";
  if (engine.mode && !auto) args.push("--mode", engine.mode);
  if (engine.model) args.push("--model", engine.model);
  if (engine.effort) args.push("--effort", engine.effort);
  if (engine.dangerouslySkipPermissions || fullAccess) args.push("--dangerously-skip-permissions");
  if (resume) args.push("--conversation", resume);
  for (const dir of addDirs) args.push("--add-dir", dir);
  if (logFile) args.push("--log-file", logFile);
  const allow = [...new Set([...antigravityAllowRules(engine), ...writableDirs.map(dir => `write_file(${dir})`)])];
  const settings = { ...(auto ? { agentMode: "auto" } : {}), ...(allow.length ? { permissions: { allow } } : {}) };
  if (Object.keys(settings).length) args.push("--settings", JSON.stringify(settings));
  // agy does not read the prompt from stdin; "=" keeps a prompt starting with "-" from parsing as a flag.
  args.push(`--print=${prompt}`);
  return args;
}

// The agent mode agy settled on, from its CLI log ("[Sonar] Resolved active tags: [jetski_mode_auto …]"):
// "auto", "default" (accept-edits included) or null when the log does not say.
export function antigravityModeFromLog(text) {
  const m = /\bjetski_mode_([a-z]+)/.exec(String(text || ""));
  return m ? m[1] : null;
}

function readAgentMode(file) {
  try { return antigravityModeFromLog(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function agyToolSummary(params = {}) {
  const entries = Object.entries(params);
  const pick = re => (entries.find(([k, v]) => re.test(k) && typeof v === "string") || [])[1];
  return shorten(pick(/command/i) || pick(/path|file/i) || pick(/query|pattern|url/i) || "");
}

// What a refused tool call was: "…: user denied permission to run command:\n<command>\nDo not attempt…"
// or "…: user denied permission for read_file(<path>)\nDo not attempt…".
const REFUSED = /user denied permission (?:to run command:\s*|for\s+)([\s\S]*?)\s*(?:\n\s*Do not attempt|$)/;

export function createAntigravityParser() {
  const texts = new Map();
  let conversationId = null, refused = "";
  return line => {
    const { msg, raw } = parseJson(line);
    if (!msg) return raw;
    if (msg.event === "init") {
      conversationId = msg.conversation_id;
      return [{ kind: "session", sessionId: msg.conversation_id, model: (msg.init && msg.init.model) || undefined }];
    }
    if (msg.event === "step_update") {
      const s = msg.step_update || {};
      if (s.step_type === "agent_response") {
        texts.set(s.step_index, (texts.get(s.step_index) || "") + (s.text_delta || ""));
        if (s.state !== "DONE") return [];
        const text = texts.get(s.step_index).trim();
        texts.delete(s.step_index);
        return text ? [{ kind: "text", text }] : [];
      }
      if (s.step_type === "tool") {
        const info = s.tool_info || {};
        if (s.state === "ACTIVE") return [{ kind: "tool", name: s.tool_name || info.name, text: agyToolSummary(info.parameters) }];
        if (s.state === "ERROR") {
          const message = String((info.error && info.error.message) || "lỗi");
          const m = REFUSED.exec(message);
          if (m && m[1]) refused = m[1];
          return [{ kind: "tool-error", text: shorten(`${s.tool_name}: ${message}`, 240) }];
        }
      }
      return [];
    }
    if (msg.event === "result") {
      const r = msg.result || {};
      const u = r.usage || {};
      const events = [];
      const denied = (r.denied_actions || []).map(d => d.display_name || d.action || "?");
      if (denied.length) events.push({ kind: "tool-error", text: `Bị từ chối (thêm allow rule trong config): ${denied.join(", ")}` });
      // A failed turn may carry no response: keep its error (quota, rate limit…) so the run can say why.
      const failure = r.status !== "SUCCESS" ? [r.status, r.error && (r.error.message || JSON.stringify(r.error))].filter(Boolean).join(": ") : "";
      const result = {
        kind: "result", isError: r.status !== "SUCCESS", subtype: String(r.status || "").toLowerCase(),
        text: r.response || failure, sessionId: r.conversation_id || conversationId,
        durationMs: r.duration_seconds ? Math.round(r.duration_seconds * 1000) : undefined,
        turns: r.num_turns, tokens: sumTokens(u.input_tokens, u.output_tokens, u.thinking_tokens),
      };
      // Headless agy cannot ask for approval: it refuses the action and ends the turn right there, yet
      // reports SUCCESS. The work is unfinished, so the turn failed.
      if (denied.length) Object.assign(result, { isError: true, subtype: "denied", denied: refused || denied.join(", ") });
      events.push(result);
      return events;
    }
    return [];
  };
}

// ---- Runner -----------------------------------------------------------------------------------

// ask: the prompt goes as a stream-json message and stdin stays open for answers (Claude only).
const TYPES = {
  claude: { build: (e, o) => buildClaudeArgs(e, o), parser: () => parseStreamLine, stdin: true, ask: (e, o) => claudeAsks(e, o.fullAccess) },
  codex: { build: (e, o) => buildCodexArgs(e, { ...o, writableDirs: o.workDir ? [o.workDir] : [] }), parser: createCodexParser, stdin: true },
  // log: agy's CLI log for the turn goes to the work dir, where run() reads the mode agy settled on.
  antigravity: { build: (e, o) => buildAntigravityArgs(e, { ...o, writableDirs: [o.cwd, o.workDir].filter(Boolean) }), parser: createAntigravityParser, stdin: false, log: true },
};

// Engine type: explicit "type" in config, else the engine's name (claude/codex/antigravity/mock).
export const engineType = (name, engine = {}) => engine.type || name;

// True when the engine's binary is an existing file or found on PATH (with PATHEXT on Windows).
export function engineAvailable(engine = {}) {
  return Boolean(engine.bin && findOnPath(engine.bin));
}

// What Claude is told when a permission request is turned down.
export const SKIPPED = "The user skipped this action. Do not try it again; go on with the rest of the work without it, and say in your summary what you could not do.";
const NOBODY = "Nobody can approve actions in this run. Do not try it again; go on without it.";

export function createEngines(cfg) {
  function command(name, opts) {
    const engine = cfg.engines[name];
    if (!engine) throw new Error(`Unknown engine "${name}"`);
    const type = engineType(name, engine);
    if (type === "mock") {
      // The mock takes Claude's flags for these two, and speaks the protocol they select.
      const ask = claudeAsks(engine, opts.fullAccess);
      const args = [engine.script, ...(opts.fullAccess ? ["--dangerously-skip-permissions"] : []), ...(ask ? ["--input-format", "stream-json"] : [])];
      return { bin: engine.bin, args, env: { MOCK_WORK_DIR: opts.workDir || "" }, parser: parseStreamLine, stdin: true, ask };
    }
    const spec = TYPES[type];
    if (!spec) throw new Error(`Engine "${name}" có type "${type}" không hỗ trợ.`);
    const logFile = spec.log && opts.workDir ? path.join(opts.workDir, `agy-${Date.now()}.log`) : "";
    const merged = { ...engine, ...(opts.overrides || {}) };
    return { bin: engine.bin, args: spec.build(merged, { ...opts, logFile }), env: {}, parser: spec.parser(), stdin: spec.stdin, logFile,
      ask: Boolean(spec.ask && spec.ask(merged, opts)) };
  }

  // Resolves { code, sessionId, result, agentMode } once the agent exits; onEvent gets every parsed
  // event. agentMode: the mode agy settled on ("auto", "default"), null for other engines.
  // onApproval(request, answer): a permission request of the agent, held until answer(allow) is
  // called (once; later calls do nothing). Without onApproval every request is refused.
  function run(name, { cwd, prompt, resume, addDirs, workDir, overrides, fullAccess = false, onEvent = () => {}, onSpawn = () => {}, onApproval = null }) {
    const { bin, args, env, parser, stdin, logFile, ask } = command(name, { cwd, resume, addDirs, workDir, overrides, prompt, fullAccess });
    return new Promise((resolve, reject) => {
      const child = spawnCommand(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
      onSpawn(child);
      let sessionId = resume || null, result = null, stderr = "";
      // stream-json input: one JSON message per line, the prompt first, then the answers.
      const send = msg => { if (child.stdin.writable) child.stdin.write(JSON.stringify(msg) + "\n"); };
      const respond = (requestId, response) => send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
      readline.createInterface({ input: child.stdout }).on("line", line => {
        for (const event of parser(line)) {
          if (event.kind === "approval") {
            let open = true;
            const answer = (allow, message) => {
              if (!open) return false;
              open = false;
              respond(event.requestId, allow ? { behavior: "allow", updatedInput: event.input } : { behavior: "deny", message: message || SKIPPED });
              return true;
            };
            if (onApproval) onApproval(event, answer); else answer(false, NOBODY);
          } else if (event.kind === "control") {
            send({ type: "control_response", response: { subtype: "error", request_id: event.requestId, error: `not supported here: ${event.subtype}` } });
          } else {
            if (event.sessionId) sessionId = event.sessionId;
            if (event.kind === "result") {
              result = event;
              if (ask) child.stdin.end(); // the turn is over: the CLI exits once its input ends
            }
            onEvent(event);
          }
        }
      });
      child.stderr.on("data", d => { stderr += d; });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (stderr.trim()) onEvent({ kind: "stderr", text: shorten(stderr, 600) });
        resolve({ code, signal, sessionId, result, agentMode: logFile ? readAgentMode(logFile) : null });
      });
      child.stdin.on("error", () => {}); // agent may exit before reading stdin
      if (ask) send({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null });
      else child.stdin.end(stdin ? prompt : undefined);
    });
  }

  return { run, command };
}
