// Wrapper around the bugzilla-bugfix skill's scripts/bugzilla.py: the deterministic, token-free steps.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

// Decisions the UI applies to Bugzilla on its own, and decisions that need the user first.
export const READY_ACTIONS = new Set(["fixed", "later", "wontfix", "duplicate", "comment"]);
export const QUESTION_ACTIONS = new Set(["ask", "needinfo"]);

export function splitTargets(text) {
  return String(text || "").split(/\s+/).map(s => s.trim()).filter(Boolean);
}

export function categorize(plan) {
  const out = { ready: [], questions: [], pending: [] };
  for (const [id, entry] of Object.entries((plan && plan.bugs) || {})) {
    const action = String(entry.action || "").toLowerCase();
    if (READY_ACTIONS.has(action)) out.ready.push(id);
    else if (QUESTION_ACTIONS.has(action)) out.questions.push(id);
    else if (action !== "skip") out.pending.push(id);
  }
  return out;
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

export const HOLD_NOTE = "On hold, not in plan.json (NeedInfo with no new information; the UI handles them)";

// digest.md without the given bugs' sections ("## <id> [STATUS] ..." up to the next section or the
// "Skipped:" footer), with the count in the title fixed and notes saying where they went. One call
// for all of them: a second call could take the first call's notes for part of a dropped section.
export function filterDigest(text, ids, notes = [`${HOLD_NOTE}: ${ids.join(", ")}`]) {
  const drop = new Set(ids.map(String));
  const out = [];
  let skipping = false, kept = 0, removed = 0;
  for (const line of String(text).split("\n")) {
    const head = /^## (\d+) \[/.exec(line);
    if (head) {
      skipping = drop.has(head[1]);
      if (skipping) removed += 1; else kept += 1;
    } else if (line.startsWith("Skipped: ")) {
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  if (!removed) return text;
  const body = out.join("\n").replace(/^# \d+ bugs/, `# ${kept} bugs`).replace(/\s*$/, "\n");
  return `${body}\n${notes.join("\n")}\n`;
}

export function createKit(cfg) {
  const script = path.join(cfg.skillDir, "scripts", "bugzilla.py");

  function run(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(cfg.python, [script, ...args], { env: process.env });
      let stdout = "", stderr = "";
      child.stdout.on("data", d => { stdout += d; });
      child.stderr.on("data", d => { stderr += d; });
      child.on("error", reject);
      child.on("close", code => resolve({ code, stdout, stderr }));
    });
  }

  function readWork(workDir) {
    const data = readJson(path.join(workDir, "bugs.json"), { bugs: [], skipped: [] });
    const server = data.server || "";
    const login = data.login || "";
    const bugs = (data.bugs || []).map(b => ({
      id: String(b.id),
      summary: b.summary,
      product: b.product,
      component: b.component,
      severity: b.severity,
      status: b.status,
      resolution: b.resolution || "",
      flags: b.flags || [],
      link: server ? `${server}/show_bug.cgi?id=${b.id}` : "",
      attachments: (b.attachments || []).filter(a => a.path).length,
      lastComment: lastComment(b),
      // Comments by anyone but us: a NeedInfo bug on hold is released when this grows.
      others: (b.comments || []).filter(c => !login || c.creator !== login).length,
      lastChange: b.last_change_time || "",
      // Who reported it: the login, and the real name if Bugzilla has one (comments call them by it).
      creator: b.creator || "",
      creatorName: b.creator_name || "",
    }));
    return { server, login, bugs, skipped: data.skipped || [], plan: readPlan(workDir) };
  }

  function lastComment(bug) {
    const comments = bug.comments || [];
    const last = comments[comments.length - 1];
    return last ? { author: String(last.creator || "").split("@")[0], text: String(last.text || "").slice(0, 400) } : null;
  }

  function readPlan(workDir) {
    return readJson(path.join(workDir, "plan.json"), { bugs: {} });
  }

  function writePlan(workDir, plan) {
    fs.writeFileSync(path.join(workDir, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
  }

  return {
    script,
    readWork,
    readPlan,
    writePlan,

    async fetch(link, workDir) {
      fs.mkdirSync(workDir, { recursive: true });
      const r = await run(["fetch", ...splitTargets(link), "--out", workDir]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `fetch exited with ${r.code}`);
      return { ...readWork(workDir), output: r.stdout };
    },

    // Applies plan.json for the given bug ids only; returns the per-bug results of the script's log.
    async apply(workDir, ids) {
      if (!ids.length) return [];
      const logs = () => fs.readdirSync(workDir).filter(f => f.startsWith("applied-"))
        .map(name => ({ name, mtime: fs.statSync(path.join(workDir, name)).mtimeMs }));
      const before = new Set(logs().map(l => l.name));
      const started = Date.now();
      const r = await run(["apply", path.join(workDir, "plan.json"), "--only", ...ids]);
      // The log is named to the second: a quick second apply in the same folder overwrites the
      // previous name, so a log written during this call also counts.
      const log = logs().filter(l => !before.has(l.name) || l.mtime >= started).sort((a, b) => b.mtime - a.mtime)[0];
      const results = log ? (readJson(path.join(workDir, log.name), {}).results || []) : [];
      if (!results.length && r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `apply exited with ${r.code}`);
      return results;
    },

    async productMap() {
      return (readJson(cfg.kitConfig, {}) || {}).products || {};
    },

    async mapProduct(product, repo, branch) {
      const args = ["map", "set", product, repo];
      if (branch) args.push("--branch", branch);
      const r = await run(args);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    },
  };
}
