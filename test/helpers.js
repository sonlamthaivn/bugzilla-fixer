// Test doubles: a temp config, a fake kit (no Python, no Bugzilla) and the real mock engine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.js";
import { createEngines } from "../server/engines.js";
import { baseOf, categorize } from "../server/kit.js";

const RESOLUTION = { needinfo: "NeedInfo", fixed: "FIXED", later: "LATER", wontfix: "WONTFIX" };

export function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bugzilla-fixer-"));
  const repo = path.join(tmp, "Game");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  // settingsFile: never the developer's own config.json. fullAccess: false: the runs here go the way
  // Claude asks its host (the stream-json path); the default, on, has its own test.
  const cfg = loadConfig({ dataDir: path.join(tmp, "data"), projectRoots: [tmp], engine: "mock", autoApply: true, fullAccess: false, port: 0, settingsFile: path.join(tmp, "config.json") });
  cfg.engines.mock2 = { ...cfg.engines.mock, type: "mock" }; // a second engine to switch to
  // The real agent CLIs are never run from tests: a turn sent to one by mistake fails at once.
  for (const name of ["claude", "codex", "antigravity"]) cfg.engines[name] = { ...cfg.engines[name], bin: path.join(tmp, `no-${name}`) };
  const calls = { apply: [], map: [], plans: [], login: [], logout: [] };
  // limitOnce: the next fetched run's agent stops on a usage limit after deciding one bug.
  // ids: the bugs a fetch returns (every bug of the world when null).
  // attach: a file the next fetched runs' agent lists as an attachment of its fixed bugs.
  // ask: a command the next fetched runs' agent asks permission for (once per run).
  // deny: "<n> <command>": the next fetched run's agent ends n turns on that command refused.
  const flags = { limitOnce: false, ids: null, attach: "", ask: "", deny: "" };
  const productMap = {};
  // Bugzilla as the fake kit sees it: each bug's status and how many comments other people wrote.
  const world = Object.fromEntries(["101", "102", "103"].map(id => [id, { status: "CONFIRMED", resolution: "", others: 1 }]));
  const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
  // The account signed in through the UI (null: signed out). Bugzilla takes the password "pw"; it has
  // locked locked@ (too many failures) and disabled gone@, and warns before a lockout for "almost".
  let signedIn ={ server: "http://bz", login: "me@example.com", name: "Trần Minh Dũng", apiKey: false };
  const kit = {
    script: "/fake/bugzilla.py",
    readPlan: dir => readJson(path.join(dir, "plan.json")),
    writePlan: (dir, plan) => fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan, null, 2)),
    async fetch(link, workDir) {
      fs.mkdirSync(path.join(workDir, "101", "att"), { recursive: true });
      fs.writeFileSync(path.join(workDir, "101", "att", "1-video.mp4"), Buffer.alloc(4096));
      const bugs = (flags.ids || Object.keys(world)).map(id => [id, world[id]]).map(([id, w]) => ({
        id, summary: "Bug " + id, product: "Game", status: w.status, resolution: w.resolution, flags: [],
        link: "http://bz/show_bug.cgi?id=" + id, others: w.others,
        creator: `qa${id}@example.com`, creatorName: { 101: "Nguyễn Thị Linh", 102: "Hoa Pham", 103: "LinhNT" }[id] || "",
      }));
      const plan = { server: "http://bz", bugs: Object.fromEntries(bugs.map(b => [b.id, { action: "", comment: "" }])) };
      fs.writeFileSync(path.join(workDir, "plan.json"), JSON.stringify(plan, null, 2));
      fs.writeFileSync(path.join(workDir, "digest.md"), `# ${bugs.length} bugs from http://bz (you: me).\n\n`
        + bugs.map(b => `## ${b.id} [${b.status}] ${b.summary}\nUI · by qa\n- qa: steps\n`).join("\n") + "\nSkipped: closed: 99\n");
      if (flags.limitOnce) { fs.writeFileSync(path.join(workDir, "mock-limit-once"), ""); flags.limitOnce = false; }
      if (flags.attach) fs.writeFileSync(path.join(workDir, "mock-attach"), flags.attach);
      if (flags.ask) fs.writeFileSync(path.join(workDir, "mock-ask"), flags.ask);
      if (flags.deny) { fs.writeFileSync(path.join(workDir, "mock-deny"), flags.deny); flags.deny = ""; }
      return { server: "http://bz", bugs, skipped: [{ id: 99, reason: "closed" }], plan };
    },
    async apply(workDir, ids) {
      calls.apply.push([...ids]);
      const plan = readJson(path.join(workDir, "plan.json"));
      calls.plans.push({ workDir, plan });
      return ids.map(id => {
        const entry = plan.bugs[id];
        const resolution = RESOLUTION[entry.action] || "";
        world[id] = { ...world[id], status: "RESOLVED", resolution };
        return { id: Number(id), result: "updated", after: "RESOLVED " + resolution, attached: (entry.attachments || []).length };
      });
    },
    async productMap() { return productMap; },
    account(base) {
      if (!signedIn || (base && base.toLowerCase() !== signedIn.server.toLowerCase())) return null;
      return { ...signedIn };
    },
    defaultServer: () => "http://bz",
    server: () => "http://bz",
    async login({ server, login, password, apiKey }) {
      calls.login.push({ server, login, apiKey }); // what the script gets besides the password
      const refuse = (reason, more = {}) => Object.assign(new Error(`Bugzilla said no (${reason})`), { reason, detail: "", remaining: null, minutes: null, until: "", ...more });
      if (login.startsWith("locked@")) throw refuse("locked", { until: "2026-12-08 16:05:12 ICT" });
      if (login.startsWith("gone@")) throw refuse("disabled", { detail: "Đã nghỉ việc." });
      if (password !== "pw") throw refuse("password", password === "almost" ? { remaining: 2, minutes: 30 } : {});
      signedIn = { server: baseOf(server), login, name: "Trần Minh Dũng", apiKey: Boolean(apiKey) };
      return { ...signedIn };
    },
    async logout(server) { calls.logout.push(server); signedIn = null; },
    async mapProduct(product, repoPath) { calls.map.push([product, repoPath]); productMap[product] = { repo: repoPath }; },
    categorize,
  };
  return { tmp, repo, cfg, kit, engines: createEngines(cfg), calls, world, flags };
}

export async function waitFor(fn, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for " + label);
}
