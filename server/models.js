// Model lists for the model dropdown, asked from each agent CLI the way their editor extensions do.
// No prompt is sent, so no tokens are spent:
//   claude:      `claude -p --input-format stream-json` + the "initialize" control request
//   codex:       `codex app-server`, JSON-RPC "initialize" then "model/list"
//   antigravity: `agy models` ("<id>\t<name>" lines; the effort is part of the id)
// Each entry: { value, label, description, efforts: [..] | null (unknown), defaultEffort }.
// value "" = the CLI's own default (no --model flag).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { engineType } from "./engines.js";
import { spawnCommand, stopProcess } from "./command.js";

const TIMEOUT = 25000;
const OK_TTL = 30 * 60 * 1000;
const ERROR_TTL = 30 * 1000;
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max|ultra)$/;

// Talks to a CLI over newline-delimited JSON on stdio until onMessage calls done(value).
function talk(bin, args, { cwd, start, onMessage, timeout = TIMEOUT }) {
  return new Promise((resolve, reject) => {
    const child = spawnCommand(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "", settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopProcess(child);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("CLI không trả lời kịp")), timeout);
    child.on("error", error => finish(error));
    child.on("close", code => finish(new Error(`CLI dừng (mã ${code})${stderr.trim() ? ": " + stderr.trim().slice(-300) : ""}`)));
    child.stderr.on("data", d => { stderr += d; });
    child.stdin.on("error", () => {});
    const send = msg => child.stdin.write(JSON.stringify(msg) + "\n");
    readline.createInterface({ input: child.stdout }).on("line", line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      try { onMessage(msg, value => finish(null, value), send); } catch (error) { finish(error); }
    });
    start(send);
  });
}

async function claudeModels(engine, cwd) {
  const res = await talk(engine.bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
    cwd,
    start: send => send({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }),
    onMessage: (msg, done) => { if (msg.type === "control_response") done(msg.response || {}); },
  });
  if (res.subtype !== "success") throw new Error(res.error || "initialize thất bại");
  const list = (res.response && res.response.models) || [];
  const efforts = m => (m.supportsEffort ? m.supportedEffortLevels || [] : []);
  const fallback = list.find(m => m.value === "default");
  return {
    defaultLabel: fallback ? (fallback.description || "").split(" · ")[0] : "",
    defaultEfforts: fallback ? efforts(fallback) : null,
    models: list.filter(m => m.value && m.value !== "default").map(m => ({
      value: m.value, label: m.displayName || m.value, description: m.description || "", efforts: efforts(m), defaultEffort: "",
    })),
  };
}

async function codexModels(engine, cwd) {
  const models = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const result = await talk(engine.bin, ["app-server"], {
      cwd,
      start: send => send({ id: 1, method: "initialize", params: { clientInfo: { name: "bugzilla-fixer", title: "Bugzilla Fixer", version: "1" } } }),
      onMessage: (msg, done, send) => {
        if (msg.id === 1) {
          if (msg.error) throw new Error(msg.error.message || "initialize thất bại");
          send({ method: "initialized" });
          send({ id: 2, method: "model/list", params: cursor ? { cursor } : {} });
        } else if (msg.id === 2) {
          if (msg.error) throw new Error(msg.error.message || "model/list thất bại");
          done(msg.result || {});
        }
      },
    });
    models.push(...(result.data || []));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  const shown = models.filter(m => !m.hidden);
  const configured = codexConfigured();
  const catalogDefault = shown.find(m => m.isDefault);
  const defaultModel = configured.model || (catalogDefault && (catalogDefault.model || catalogDefault.id)) || "";
  const defaultEntry = shown.find(m => (m.model || m.id) === defaultModel);
  return {
    defaultLabel: [defaultEntry ? defaultEntry.displayName : defaultModel, configured.effort].filter(Boolean).join(" · "),
    defaultEfforts: defaultEntry ? (defaultEntry.supportedReasoningEfforts || []).map(e => e.reasoningEffort) : null,
    models: shown.map(m => ({
      value: m.model || m.id, label: m.displayName || m.model || m.id, description: m.description || "",
      efforts: (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort || "",
    })),
  };
}

// The model and effort set in ~/.codex/config.toml (top-level keys only), i.e. what "default" means.
function codexConfigured() {
  let text = "";
  try { text = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml"), "utf8"); } catch { return {}; }
  const top = text.split(/^\s*\[/m)[0];
  const get = key => (new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m").exec(top) || [])[1] || "";
  return { model: get("model"), effort: get("model_reasoning_effort") };
}

function agyModels(engine, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawnCommand(engine.bin, ["models"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { stopProcess(child); reject(new Error("CLI không trả lời kịp")); }, TIMEOUT);
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(String(stderr || `agy models dừng (mã ${code})`).trim().slice(-300)));
      const models = String(stdout).split("\n").map(line => line.split("\t")).filter(p => p.length >= 2 && p[0].trim())
        .map(([id, name]) => ({
          value: id.trim(), label: name.trim(), description: "",
          // "gemini-4-argon-high": the effort is part of the model, so the effort field stays unset.
          efforts: EFFORT_SUFFIX.test(id.trim()) ? [] : null, defaultEffort: "",
        }));
      if (!models.length) return reject(new Error("agy models không trả về model nào"));
      resolve({ defaultLabel: "", defaultEfforts: null, models });
    });
  });
}

const PROBES = { claude: claudeModels, codex: codexModels, antigravity: agyModels };

export function createModelCatalog(cfg) {
  const cache = new Map(); // engine name -> { at, ttl, promise }
  const cwd = cfg.dataDir;

  async function load(name) {
    const engine = cfg.engines[name];
    const type = engineType(name, engine);
    if (type === "mock") return { defaultLabel: "", defaultEfforts: null, models: [] };
    const probe = PROBES[type];
    if (!probe) throw new Error(`Không biết cách lấy danh sách model của "${type}".`);
    fs.mkdirSync(cwd, { recursive: true });
    return probe(engine, cwd);
  }

  return {
    // { engine, models, defaultLabel, defaultEfforts, error? }: on failure the UI lets the user type a name.
    async list(name, { refresh = false } = {}) {
      if (!cfg.engines[name]) throw new Error(`Engine "${name}" chưa được cấu hình.`);
      const hit = cache.get(name);
      if (!refresh && hit && Date.now() - hit.at < hit.ttl) return hit.promise;
      const entry = { at: Date.now(), ttl: OK_TTL };
      entry.promise = load(name)
        .then(r => ({ engine: name, ...r }))
        .catch(error => {
          entry.ttl = ERROR_TTL;
          return { engine: name, models: [], defaultLabel: "", defaultEfforts: null, error: error.message };
        });
      cache.set(name, entry);
      return entry.promise;
    },
  };
}
