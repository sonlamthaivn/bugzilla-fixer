// Wrapper around the bugzilla-bugfix skill's scripts/bugzilla.py: the deterministic, token-free steps.
import fs from "node:fs";
import path from "node:path";
import { pythonCommand, spawnCommand } from "./command.js";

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

// Server base URL of a Bugzilla link (as the script's base_of): scheme, host and any path prefix.
const CGI = ["/show_bug.cgi", "/buglist.cgi", "/rest/", "/rest.cgi", "/index.cgi", "/attachment.cgi", "/query.cgi"];
export function baseOf(link) {
  const m = /^(https?:\/\/[^/?#\s]+)([^?#\s]*)/i.exec(String(link || "").trim());
  if (!m) return null;
  let rest = m[2];
  for (const marker of CGI) {
    const i = rest.indexOf(marker);
    if (i >= 0) { rest = rest.slice(0, i); break; }
  }
  return m[1] + rest.replace(/\/+$/, "");
}

// What the script says when Bugzilla refuses the saved account, or there is none: told in the UI's words.
export function explainKitError(text) {
  const t = String(text || "").trim();
  if (/No credentials for/i.test(t)) return "Bạn chưa đăng nhập Bugzilla (hoặc đã đăng xuất): bạn đăng nhập rồi thử lại nhé.";
  if (/Web login failed|(username|login) or password you entered is not valid|API key you specified is invalid/i.test(t)) {
    return "Bugzilla không nhận tài khoản đã lưu (có thể mật khẩu vừa đổi): bạn đăng xuất rồi đăng nhập lại nhé.";
  }
  if (/Bugzilla locked this login/i.test(t)) return "Bugzilla đang tạm khoá đăng nhập tài khoản này vì nhập sai mật khẩu nhiều lần: bạn đợi một lúc rồi thử lại nhé.";
  if (/The account is disabled on/i.test(t)) return "Tài khoản Bugzilla này đã bị vô hiệu hoá: bạn liên hệ người quản trị Bugzilla nhé.";
  return t;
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

  // The account signed in through the UI is the one the script uses: same config file, and no
  // BUGZILLA_LOGIN/PASSWORD/API_KEY/URL from the environment overriding it behind the UI's back.
  // UTF-8 in and out, also where Windows would default to a code page.
  const env = { ...process.env, BUGZILLA_KIT_CONFIG: cfg.kitConfig, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  const python = pythonCommand(cfg.python);
  for (const name of ["BUGZILLA_URL", "BUGZILLA_LOGIN", "BUGZILLA_PASSWORD", "BUGZILLA_API_KEY"]) delete env[name];

  // input: text for the script's stdin (secrets go there, never in argv, which other users can read).
  // onSpawn gets the child, so that a cancel can stop it.
  function run(args, input = "", onSpawn = null) {
    return new Promise((resolve, reject) => {
      const child = spawnCommand(python.cmd, [...python.pre, script, ...args], { env });
      if (onSpawn) onSpawn(child);
      let stdout = "", stderr = "";
      child.stdout.on("data", d => { stdout += d; });
      child.stderr.on("data", d => { stderr += d; });
      child.on("error", reject);
      child.on("close", code => resolve({ code, stdout, stderr }));
      child.stdin.on("error", () => {}); // the script may exit before reading
      child.stdin.end(input);
    });
  }

  // The kit config's accounts. The UI signs in on the Bugzilla of the config (server()); other servers
  // that have an account (set up by hand) still work for their own links.
  function kitConfig() {
    const data = readJson(cfg.kitConfig, {}) || {};
    return { servers: data.servers || {}, products: data.products || {}, defaultServer: data.default_server || "" };
  }

  function defaultServer() {
    const { servers, defaultServer: base } = kitConfig();
    const names = Object.keys(servers);
    return base || (names.length === 1 ? names[0] : "");
  }

  // The Bugzilla everyone signs in to: cfg.bugzillaUrl, else the kit config's default server.
  const server = () => baseOf(cfg.bugzillaUrl) || defaultServer();

  // { server, login, name, apiKey } without the secrets, or null when nobody is signed in there.
  function account(base = server()) {
    if (!base) return null;
    const { servers } = kitConfig();
    const key = Object.keys(servers).find(k => k.toLowerCase() === String(base).toLowerCase());
    const entry = (key && servers[key]) || {};
    if (!entry.login || !(entry.password || entry.api_key)) return null;
    return { server: key, login: entry.login, name: entry.name || "", apiKey: Boolean(entry.api_key) };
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

    async fetch(link, workDir, { onSpawn = null } = {}) {
      fs.mkdirSync(workDir, { recursive: true });
      const r = await run(["fetch", ...splitTargets(link), "--out", workDir], "", onSpawn);
      if (r.code !== 0) throw new Error(explainKitError(r.stderr || r.stdout) || `fetch exited with ${r.code}`);
      return { ...readWork(workDir), output: r.stdout };
    },

    // Applies plan.json for the given bug ids only; returns the per-bug results of the script's log.
    // Attachments must be pasted images: in the plan folder's images/ or in the uploads (the script
    // refuses others; runs.js lets through only the user's own).
    async apply(workDir, ids) {
      if (!ids.length) return [];
      const logs = () => fs.readdirSync(workDir).filter(f => f.startsWith("applied-"))
        .map(name => ({ name, mtime: fs.statSync(path.join(workDir, name)).mtimeMs }));
      const before = new Set(logs().map(l => l.name));
      const started = Date.now();
      const roots = [path.join(workDir, "images"), path.join(cfg.dataDir, "uploads")];
      const r = await run(["apply", path.join(workDir, "plan.json"), "--only", ...ids, ...roots.flatMap(root => ["--attach-root", root])]);
      // The log is named to the second: a quick second apply in the same folder overwrites the
      // previous name, so a log written during this call also counts.
      const log = logs().filter(l => !before.has(l.name) || l.mtime >= started).sort((a, b) => b.mtime - a.mtime)[0];
      const results = log ? (readJson(path.join(workDir, log.name), {}).results || []) : [];
      if (!results.length && r.code !== 0) throw new Error(explainKitError(r.stderr || r.stdout) || `apply exited with ${r.code}`);
      return results;
    },

    async productMap() {
      return kitConfig().products;
    },

    account,
    defaultServer,
    server,

    // Checks the account on Bugzilla and saves it (the script does both). When Bugzilla or the input
    // says no, throws with .reason (input, server, api_key, or the login form's password, locked,
    // disabled) and what Bugzilla told: remaining tries and lockout minutes, until when, an admin's reason.
    async login({ server: base = server(), login, password, apiKey = "" }) {
      const r = await run(["login", String(base)], JSON.stringify({ login, password, api_key: apiKey }));
      let out = null;
      try { out = JSON.parse(r.stdout); } catch { /* not JSON: the script failed before answering */ }
      if (!out) throw Object.assign(new Error((r.stderr || r.stdout).trim() || `login exited with ${r.code}`), { reason: "server" });
      if (!out.ok) {
        const { reason, detail = "", remaining = null, minutes = null, until = "" } = out;
        throw Object.assign(new Error(out.message), { reason, detail, remaining, minutes, until });
      }
      return account(out.server);
    },

    // Forgets the account of a server (the one everyone signs in to by default); the address stays.
    async logout(base = server()) {
      const r = await run(["logout", ...(base ? [String(base)] : [])]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `logout exited with ${r.code}`);
    },

    async mapProduct(product, repo, branch) {
      const args = ["map", "set", product, repo];
      if (branch) args.push("--branch", branch);
      const r = await run(args);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    },
  };
}
