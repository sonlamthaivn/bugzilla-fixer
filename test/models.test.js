import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModelCatalog } from "../server/models.js";

// Executable stand-ins that speak each CLI's protocol; each run appends a line to calls.log. Windows
// runs no shebang: there the stand-in is a script with an npm-style .cmd shim next to it.
function fakeBin(dir, name, body) {
  const file = path.join(dir, name);
  const code = `require("fs").appendFileSync(${JSON.stringify(path.join(dir, "calls.log"))}, ${JSON.stringify(name)} + " " + process.argv.slice(2).join(" ") + "\\n");\n${body}`;
  if (process.platform === "win32") {
    fs.writeFileSync(file + ".js", code);
    fs.writeFileSync(file + ".cmd", `@"%~dp0\\${name}.js" %*\r\n`);
    return file;
  }
  fs.writeFileSync(file, `#!${process.execPath}\n${code}`);
  fs.chmodSync(file, 0o755);
  return file;
}

const LINES = `const out = o => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = require("readline").createInterface({ input: process.stdin });
setTimeout(() => process.exit(0), 5000);`;

const CLAUDE = `${LINES}
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.type !== "control_request" || msg.request.subtype !== "initialize") return;
  out({ type: "system", subtype: "hook_started" });
  out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { models: [
    { value: "default", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday tasks", supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
    { value: "opus", displayName: "Opus 5.5", description: "For complex work", supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
    { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "Fastest" },
  ] } } });
});`;

const CODEX = `${LINES}
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") out({ id: msg.id, result: { userAgent: "fake" } });
  if (msg.method === "model/list") out({ id: msg.id, result: { nextCursor: null, data: [
    { id: "gpt-a", model: "gpt-a", displayName: "GPT-A", description: "Fast", hidden: false, isDefault: true, defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "ultra", description: "" }] },
    { id: "gpt-b", model: "gpt-b", displayName: "GPT-B", description: "Deep", hidden: false, isDefault: false, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }, { reasoningEffort: "max", description: "" }] },
    { id: "gpt-old", model: "gpt-old", displayName: "Old", description: "", hidden: true, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
  ] } });
});`;

const AGY = `if (process.argv[2] === "models") process.stdout.write("Fetching available models...\\nmodel-x-high\\tModel X (High)\\nplain\\tPlain\\n");`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bf-models-"));
  const codexHome = path.join(dir, "codex-home");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-b"\nmodel_reasoning_effort = "max"\n\n[profiles.x]\nmodel = "gpt-a"\n');
  const cfg = {
    dataDir: path.join(dir, "data"),
    engines: {
      claude: { bin: fakeBin(dir, "claude", CLAUDE) },
      codex: { bin: fakeBin(dir, "codex", CODEX) },
      antigravity: { bin: fakeBin(dir, "agy", AGY) },
      mock: { bin: process.execPath },
      broken: { type: "claude", bin: path.join(dir, "missing") },
    },
  };
  const calls = () => fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n");
  return { dir, cfg, codexHome, calls };
}

test("model lists come from each CLI without a prompt: Claude Code, Codex, Antigravity", async () => {
  const { cfg, codexHome, calls } = setup();
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const catalog = createModelCatalog(cfg);

    const claude = await catalog.list("claude");
    assert.equal(claude.error, undefined);
    assert.equal(claude.defaultLabel, "Opus 5.5", "the default entry becomes the 'Mặc định' option");
    assert.deepEqual(claude.defaultEfforts, ["low", "high", "max"]);
    assert.deepEqual(claude.models.map(m => [m.value, m.label, m.efforts]), [
      ["opus", "Opus 5.5", ["low", "high", "max"]],
      ["claude-haiku-4-5", "Haiku 4.5", []],
    ]);
    assert.match(calls()[0], /^claude -p --input-format stream-json --output-format stream-json --verbose$/);

    const codex = await catalog.list("codex");
    assert.deepEqual(codex.models.map(m => m.value), ["gpt-a", "gpt-b"], "hidden models are left out");
    assert.deepEqual(codex.models[0].efforts, ["low", "ultra"]);
    assert.equal(codex.models[1].defaultEffort, "medium");
    assert.equal(codex.defaultLabel, "GPT-B · max", "default = the model and effort in ~/.codex/config.toml");
    assert.deepEqual(codex.defaultEfforts, ["medium", "max"]);

    const agy = await catalog.list("antigravity");
    assert.deepEqual(agy.models.map(m => [m.value, m.label, m.efforts]), [["model-x-high", "Model X (High)", []], ["plain", "Plain", null]]);

    assert.deepEqual((await catalog.list("mock")).models, []);
    const broken = await catalog.list("broken");
    assert.deepEqual(broken.models, []);
    assert.ok(broken.error, "a failing CLI gives an error the UI shows, not an exception");
    await assert.rejects(catalog.list("nope"), /chưa được cấu hình/);

    const before = calls().length;
    await catalog.list("claude");
    assert.equal(calls().length, before, "cached");
    await catalog.list("claude", { refresh: true });
    assert.equal(calls().length, before + 1, "refresh asks the CLI again");
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
  }
});
