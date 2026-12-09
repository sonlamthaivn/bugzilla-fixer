// A run = one Bugzilla link processed end to end:
//   fetch (script) -> hold back NeedInfo bugs with no news (store.js) -> agent round (triage + fix,
//   writes plan.json) -> apply ready decisions (script; a run in manual mode stops for the user)
//   -> wait for the user on "ask"/"needinfo" bugs -> another agent round with the answers -> ...
// Run state lives in data/runs/<id>/run.json; the agent's events also go to events.jsonl.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { baseOf, categorize, filterDigest, HOLD_NOTE, QUESTION_ACTIONS, READY_ACTIONS, splitTargets } from "./kit.js";
import { branchOf, listProjects, resolveProject } from "./projects.js";
import { engineAvailable } from "./engines.js";
import { HttpError } from "./errors.js";
import { dress, givenName } from "./voice.js";
import { pythonCommand, stopProcess } from "./command.js";
import { createProjectStore, projectKey } from "./store.js";
import { IMAGE_NAME, compactRunDir, createUploads, dirSize, freeableSize, imageType, isStoredImage } from "./storage.js";

export { HttpError };

const ACTIVE = new Set(["fetching", "fixing", "applying"]);
// Runs that will not move again by themselves: safe to free automatically.
const FINISHED = new Set(["done", "error", "cancelled", "interrupted"]);
// Runs whose status follows their bugs, recomputed when something changes elsewhere.
const RESTING = new Set(["waiting", "review", "done"]);
const LOG_LIMIT = 400;
const DAY = 86400000;
const KILL_AFTER = 5000; // a cancelled agent still running then gets SIGKILL
const stateOf = b => `${b.status || ""} ${b.resolution || ""}`.trim();
// Out of tokens, quota, rate or budget limits, as the CLIs word them (result, last errors, stderr).
const LIMIT = /usage limit|rate.?limit|quota|resource.?exhausted|credit balance|insufficient.?(quota|credit|balance|funds)|too many requests|\b429\b|limit reached|hit your (usage )?limit|out of (tokens|credits)|max.?budget|exceeded your/i;
const clip = (text, max = 300) => { const s = String(text || "").replace(/\s+/g, " ").trim(); return s.length > max ? s.slice(0, max - 1) + "…" : s; };
// Runs of one project work side by side on different bugs, in the same working tree.
const SHARED_REPO = "- Other agents may be fixing other bugs in this repo at the same time: touch only what your bugs need, undo your own edits by hand (never git checkout, restore, stash or reset), and if a check fails in code you did not change, say so instead of fixing it.";
const BUSY_NOTE = "Being fixed by another agent in this repo right now, not in plan.json";
// Windows has no python3: the agent is told the command that works here.
const pythonNote = python => (python && python !== "python3" ? [`- Python here: \`${python}\` (where the skill says python3).`] : []);

// voice: the server dresses comments for testers (voice.js), so the agent writes the content only.
const planRules = (workDir, voice = true) => [
  `Record each decision in ${workDir}/plan.json:`,
  '- "fixed" / "later" / "wontfix" with "comment": the short Vietnamese comment for testers.',
  '- "needinfo" with "comment" (Vietnamese question for the tester) and "question" (Vietnamese: what you need, for the user, who may answer instead).',
  '- "ask" with "question" (Vietnamese, a line each: what to decide, every option as "A) …", then "Đề xuất: …").',
  ...(voice ? ['Comments: content only, short, clear and complete; no greeting or thanks (the UI adds them). If you address the tester, call them "bạn" and yourself "mình".'] : []),
  'Do not run `bugzilla.py apply`, add "attachments" or commit: the UI updates Bugzilla after review.',
  "Finish with a short Vietnamese summary.",
];

export function firstPrompt({ skillDir, workDir, request, images = [], news = [], voice = true, python = "" }) {
  return [
    `Use the bugzilla-bugfix skill (${skillDir}/SKILL.md) in UI mode.`,
    `Work dir: ${workDir}`,
    "- The bugs are already fetched there: read digest.md, do not run fetch again.",
    "- The game repo is the current directory.",
    ...pythonNote(python),
    SHARED_REPO,
    `- Extra request from the user: ${String(request || "").trim() || "none"}.`,
    ...(images.length ? [`- Images from the user, look at them: ${images.join(", ")}`] : []),
    ...(news.length ? [`- Were NeedInfo, new information since (read their newest comments): ${news.join(", ")}.`] : []),
    "Triage every bug in plan.json, fix the ones you clearly understand, and verify with the project's checks.",
    ...planRules(workDir, voice),
  ].join("\n");
}

// The round after an agent stopped (out of tokens, error, cancel, restart), on the same or another
// engine/model. mode "resume": the same session goes on (it remembers everything); "rejoin": this
// engine's earlier session goes on, told that another agent worked meanwhile; "new": a fresh session
// takes the run over from the files (digest, plan.json, the repo's uncommitted changes) and a recap.
export function continuePrompt({ mode, skillDir, workDir, request, requestImages = [], previous, reason, decided = [], undecided = [], answers = [], notes = "", text = "", images = [], voice = true, python = "" }) {
  const task = `Task: ${String(text || "").trim() || "finish the work: triage and fix the bugs still undecided in plan.json, verify, and record the decisions."}`;
  const pictures = images.length ? [`Images from the user, look at them: ${images.join(", ")}`] : [];
  const todo = `Decided in plan.json: ${decided.join(", ") || "none"}. Still to decide: ${undecided.join(", ") || "none"}.`;
  if (mode === "resume") {
    return [
      `UI mode, same work dir: ${workDir}`,
      `Your previous turn stopped before it finished (${reason}). Continue from where you stopped: plan.json and the repo keep what you already did.`,
      task, ...pictures,
      "Record the decisions in plan.json as before. Do not apply or commit. Finish with a short Vietnamese summary.",
    ].join("\n");
  }
  if (mode === "rejoin") {
    return [
      `UI mode, same work dir: ${workDir}`,
      `Since your last turn another agent (${previous}) worked on this run and stopped (${reason}). Re-read plan.json and check git status / git diff before going on.`,
      todo, task, ...pictures,
      "Record the decisions in plan.json as before. Do not apply or commit. Finish with a short Vietnamese summary.",
    ].join("\n");
  }
  return [
    `Use the bugzilla-bugfix skill (${skillDir}/SKILL.md) in UI mode.`,
    `Work dir: ${workDir}`,
    `You take over a run that another agent (${previous}) could not finish (${reason}).`,
    "- The bugs are already fetched there: read digest.md, do not run fetch again.",
    "- The game repo is the current directory and holds the previous agent's uncommitted changes: check git status and git diff first, build on them, do not redo them.",
    ...pythonNote(python),
    SHARED_REPO,
    `- ${todo} Keep the decisions already made unless clearly wrong.`,
    ...(answers.length ? ["- The user's answers so far:", ...answers.map(a => `  - Bug ${a.id}: ${a.text}`
      + (a.images && a.images.length ? ` [images, look at them: ${a.images.join(", ")}]` : ""))] : []),
    `- Extra request from the user: ${String(request || "").trim() || "none"}.`,
    ...(requestImages.length ? [`- Images from the user with that request, look at them: ${requestImages.join(", ")}`] : []),
    ...(notes ? [`- Last notes of the previous agent: ${notes}`] : []),
    task, ...pictures,
    ...planRules(workDir, voice),
  ].join("\n");
}

// After the agent ended its turn on a command it was refused (agy cannot ask anyone): the same
// session goes on without that command.
export function skipPrompt({ workDir, refused }) {
  return [
    `UI mode, same work dir: ${workDir}`,
    `Your last command was refused, which ended your turn: ${refused}. Nobody can approve commands in this run.`,
    "Do not run it again, nor any other command that needs approval: go on with the rest of the work without it, and say in your summary what you could not check because of it.",
    "Record the decisions in plan.json as before. Do not apply or commit. Finish with a short Vietnamese summary.",
  ].join("\n");
}

export function answersPrompt({ workDir, answers }) {
  return [
    `UI mode, same work dir: ${workDir}`,
    "ANSWERS from the user:",
    ...answers.map(a => `- Bug ${a.id} (${a.summary}): ${String(a.text || "").trim() || "see the images"}`
      + (a.images && a.images.length ? ` [images, look at them: ${a.images.join(", ")}]` : "")),
    "Do what the answers say: fix, verify, and update these bugs in plan.json (fixed/later/wontfix with a Vietnamese comment, or ask/needinfo again if still unclear).",
    "Do not apply or commit. Finish with a short Vietnamese summary.",
  ].join("\n");
}

export function createRunManager({ cfg, kit, engines }) {
  const runsDir = path.join(cfg.dataDir, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const store = createProjectStore(cfg.dataDir);
  const uploads = createUploads(cfg.dataDir);
  const runs = new Map();
  const subscribers = new Map(); // run id -> listeners of that run's state and log
  const watchers = new Set(); // listeners of "something in the overview changed"
  const children = new Map();
  // The flow under way per run (pipeline, answers, continue): { cancelled, done }. cancel() marks it,
  // and from then on it stops at its next step and changes the run no more: the status may already
  // belong to a continue.
  const flows = new Map();
  const begin = run => { const flow = { cancelled: false, done: null }; flows.set(run.id, flow); return flow; };
  // The agent's permission requests waiting for the user, per run: request id -> answer(allow). The
  // run shows them in run.approvals; they end with the turn.
  const waits = new Map();
  const saveTimers = new Map();
  const sizes = new Map();
  let applyChain = Promise.resolve();

  for (const id of fs.readdirSync(runsDir)) {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(runsDir, id, "run.json"), "utf8"));
      runs.set(run.id, run);
    } catch { /* not a run folder */ }
  }

  function save(run, now = false) {
    if (run.deleted) return;
    clearTimeout(saveTimers.get(run.id));
    const write = () => {
      saveTimers.delete(run.id);
      if (run.deleted) return;
      fs.mkdirSync(path.join(runsDir, run.id), { recursive: true });
      fs.writeFileSync(path.join(runsDir, run.id, "run.json"), JSON.stringify(run, null, 2));
    };
    if (now) write(); else saveTimers.set(run.id, setTimeout(write, 300));
  }

  function emit(run, type, data) {
    for (const fn of subscribers.get(run.id) || []) fn(type, data);
  }

  function changed() {
    for (const fn of watchers) { try { fn(); } catch { /* closed stream */ } }
  }

  function setStatus(run, status, extra = {}) {
    Object.assign(run, extra, { status, updatedAt: Date.now() });
    save(run, true);
    emit(run, "state", run);
    changed();
  }

  // A change that is not a status change (a send, a release, a newer run): refresh open pages.
  function touched(run) {
    save(run);
    emit(run, "state", run);
  }

  function log(run, event) {
    const entry = { ...event, at: Date.now(), round: run.round };
    run.log.push(entry);
    if (run.log.length > LOG_LIMIT) run.log.splice(0, run.log.length - LOG_LIMIT);
    if (!run.deleted) fs.appendFile(path.join(runsDir, run.id, "events.jsonl"), JSON.stringify(entry) + "\n", () => {});
    save(run);
    emit(run, "log", entry);
  }

  const step = (run, text) => log(run, { kind: "step", text });
  const find = (run, id) => run.bugs.find(b => b.id === String(id));
  // The tester voice is chosen per run (options.testerVoice); runs from before that follow the config.
  const voiceOn = run => (run.options && run.options.testerVoice !== undefined ? run.options.testerVoice !== false : cfg.testerVoice !== false);
  // What comments call a bug's reporter: config.testerNames (by login, or the part before "@"), else
  // the given name in their Bugzilla real name, else nothing ("bạn").
  const nameOf = bug => {
    const login = String(bug.creator || "");
    const names = cfg.testerNames || {};
    return String(names[login] || names[login.split("@")[0]] || givenName(bug.creatorName)).trim();
  };
  const voiced = (run, action, text, bug) => (voiceOn(run) ? dress(action, text, bug.id, nameOf(bug)) : String(text || "").trim());
  const needsApply = b => !b.applied || b.applied.action !== b.action || b.applied.comment !== b.comment;
  const repoOf = run => (run.project ? run.project.path : null);
  // A project is its folder, however the path was typed (a trailing slash, "..").
  const runsOf = repo => {
    if (!repo) return [];
    const dir = path.resolve(repo);
    return [...runs.values()].filter(r => r.project && path.resolve(r.project.path) === dir);
  };
  const imagePath = (run, name) => path.join(run.workDir, "images", name);
  const describe = r => `#${r.id}: ${r.result}${r.after ? " → " + r.after : ""}${r.attached ? ` · ${r.attached} ảnh` : ""}${r.error ? " · " + r.error : ""}`;

  // The newest decision per bug across a project's runs; a held copy only stands in for its origin.
  function latest(repo) {
    const map = new Map();
    if (!repo) return map;
    for (const run of runsOf(repo)) {
      for (const bug of run.bugs) {
        if (!bug.action) continue;
        const at = bug.decidedAt || run.createdAt;
        const cur = map.get(bug.id);
        if (!cur || at > cur.at || (at === cur.at && cur.bug.held && !bug.held)) map.set(bug.id, { at, run, bug });
      }
    }
    return map;
  }

  // A later decision on this bug in another run of the project: this record is history then.
  function newerDecision(run, bug, lat = latest(repoOf(run))) {
    const rec = lat.get(bug.id);
    return rec && rec.run !== run && rec.at > (bug.decidedAt || run.createdAt) ? rec : null;
  }

  const waitingBugs = (run, lat = latest(repoOf(run))) =>
    run.bugs.filter(b => QUESTION_ACTIONS.has(b.action) && !b.handled && !newerDecision(run, b, lat));

  function readyToApply(run, lat = latest(repoOf(run))) {
    if (!run.workDir || !fs.existsSync(path.join(run.workDir, "plan.json"))) return [];
    return categorize(kit.readPlan(run.workDir)).ready.filter(id => {
      const bug = find(run, id);
      return bug && !bug.held && READY_ACTIONS.has(bug.action) && needsApply(bug) && !newerDecision(run, bug, lat);
    });
  }

  function restingStatus(run, lat = latest(repoOf(run))) {
    if (waitingBugs(run, lat).length) return "waiting";
    if (run.options && run.options.autoApply === false && readyToApply(run, lat).length) return "review";
    return "done";
  }

  function refresh(run) {
    if (run.deleted) return;
    const status = RESTING.has(run.status) ? restingStatus(run) : run.status;
    if (status !== run.status) setStatus(run, status); else touched(run);
  }

  function refreshProject(repo, except) {
    if (repo) for (const r of runsOf(repo)) if (r !== except && !ACTIVE.has(r.status)) refresh(r);
  }

  // What the user can do with a bug now; the UI groups bugs by it.
  function bugState(run, bug, hold, newer) {
    const asking = !bug.handled && run.status === "waiting";
    if (bug.action === "needinfo") {
      if (bug.handled === "answered") return "answered";
      if (newer) return "newer";
      if (hold) return hold.sent ? "sent" : asking ? "question" : "needinfo";
      if (bug.released >= (bug.decidedAt || 0)) return "released"; // a later send clears it
      if (bug.applied && bug.applied.action === "needinfo") return "sent";
      return asking ? "question" : "needinfo";
    }
    if (newer) return "newer";
    if (bug.action === "ask") return bug.handled === "answered" ? "answered" : bug.handled ? "skipped" : asking ? "question" : "ask";
    if (READY_ACTIONS.has(bug.action)) return needsApply(bug) ? "pending" : "applied";
    return bug.action ? "other" : "undecided";
  }

  function mergePlan(run) {
    const plan = kit.readPlan(run.workDir);
    const now = Date.now();
    for (const bug of run.bugs) {
      if (bug.held) continue; // on hold: not the agent's bug in this run
      const entry = (plan.bugs || {})[bug.id] || {};
      const action = String(entry.action || "").toLowerCase();
      // bug.said = the plan.json comment last taken in: one the agent just wrote gets the tester voice;
      // one the server or the user put there stays as it is.
      const said = entry.comment || "";
      const fresh = said !== (bug.said ?? bug.comment) || action !== bug.action;
      const next = { action, comment: fresh ? voiced(run, action, said, bug) : bug.comment, question: entry.question || "" };
      if (next.action !== bug.action || next.comment !== bug.comment || next.question !== bug.question) {
        Object.assign(bug, next, { decidedAt: now });
      }
      bug.said = said;
    }
  }

  // New information on a held bug: a comment by someone else, or a status someone else changed.
  function hasNews(bug, hold) {
    if (typeof hold.others === "number" && typeof bug.others === "number" && bug.others > hold.others) return true;
    const expected = hold.sent ? hold.sent.after : hold.state;
    return Boolean(expected) && Boolean(stateOf(bug)) && stateOf(bug) !== expected;
  }

  // NeedInfo bugs decided in an earlier run of this project stay with the user until new
  // information arrives (setAside takes them out of plan.json and digest.md before the agent starts).
  function holdBack(run) {
    const repo = repoOf(run);
    const held = [], news = [];
    for (const bug of run.bugs) {
      const hold = store.hold(repo, bug.id);
      if (!hold) continue;
      if (hasNews(bug, hold)) {
        store.dropHold(repo, bug.id);
        news.push(bug.id);
        continue;
      }
      Object.assign(bug, {
        action: "needinfo", comment: hold.comment, question: hold.question, handled: "held",
        held: { runId: hold.runId, at: hold.at }, decidedAt: hold.at,
      });
      held.push(bug.id);
    }
    if (news.length) changed();
    return { held, news };
  }

  // While a run is active, the bugs its agent turn has (run.working) are its own. Returns the other
  // runs of the project that have any of these bugs now: [{ run, ids }].
  function claims(run, ids) {
    const wanted = new Set(ids.map(String));
    return runsOf(repoOf(run))
      .filter(other => other !== run && ACTIVE.has(other.status) && Array.isArray(other.working))
      .map(other => ({ run: other, ids: other.working.filter(id => wanted.has(id)) }))
      .filter(claim => claim.ids.length);
  }

  const busyText = taken => taken.map(c => `bug ${c.ids.join(", ")} đang được lượt ${c.run.id} xử lý`).join("; ");

  // A new run leaves the bugs another run is fixing right now to that run: out of run.bugs, listed
  // with the skipped ones.
  function takeOut(run) {
    const taken = claims(run, run.bugs.filter(b => !b.held).map(b => b.id));
    const owner = new Map(taken.flatMap(c => c.ids.map(id => [id, c.run])));
    if (!owner.size) return taken;
    run.skipped = [...(run.skipped || []), ...run.bugs.filter(b => owner.has(b.id)).map(b => ({
      id: b.id, status: b.status, resolution: b.resolution, summary: b.summary,
      reason: `để lượt ${owner.get(b.id).id} sửa`, runId: owner.get(b.id).id, runAt: owner.get(b.id).createdAt,
    }))];
    run.bugs = run.bugs.filter(b => !owner.has(b.id));
    return taken;
  }

  // The bugs this run's agent does not get leave plan.json and digest.md, with a note saying why.
  function setAside(run, held, taken) {
    const busy = taken.flatMap(c => c.ids);
    if (!held.length && !busy.length) return;
    const plan = kit.readPlan(run.workDir);
    for (const id of [...held, ...busy]) delete (plan.bugs || {})[id];
    kit.writePlan(run.workDir, plan);
    const digest = path.join(run.workDir, "digest.md");
    if (!fs.existsSync(digest)) return;
    fs.writeFileSync(digest, filterDigest(fs.readFileSync(digest, "utf8"), [...held, ...busy], [
      ...(held.length ? [`${HOLD_NOTE}: ${held.join(", ")}`] : []),
      ...(busy.length ? [`${BUSY_NOTE}: ${busy.join(", ")}`] : []),
    ]));
  }

  // After a round: this run's NeedInfo decisions become holds, any other newer decision ends one.
  function syncHolds(run) {
    const repo = repoOf(run);
    if (!repo) return;
    for (const bug of run.bugs) {
      if (bug.held || !bug.action) continue;
      const at = bug.decidedAt || run.createdAt;
      const current = store.hold(repo, bug.id);
      if (current && (current.at || 0) > at) continue; // a newer decision elsewhere owns it
      const keep = bug.action === "needinfo" && bug.handled !== "answered" && !(bug.released >= at);
      if (!keep) {
        if (current && store.dropHold(repo, bug.id)) changed();
        continue;
      }
      if (current && current.at === at) continue;
      const sent = bug.applied && bug.applied.action === "needinfo" && bug.applied.at >= at;
      store.setHold(repo, bug.id, {
        summary: bug.summary, link: bug.link, server: run.server, comment: bug.comment, question: bug.question,
        runId: run.id, at, others: bug.others, state: stateOf(bug),
        sent: sent ? { at: bug.applied.at, after: bug.applied.after, result: bug.applied.result, attached: bug.applied.attached || 0 } : null,
      }, run.project.name);
      changed();
    }
  }

  // One Bugzilla update at a time: kit.apply matches the script's log by time, and it is one account.
  let updating = 0; // updates queued or running
  let fetching = 0; // fetch scripts running, cancelled runs' included until they exit
  function serial(fn) {
    updating += 1;
    const next = applyChain.then(fn);
    applyChain = next.catch(() => {});
    next.finally(() => { updating -= 1; }).catch(() => {});
    return next;
  }

  // plan.json gets what the UI shows, since the script posts what it reads: the comments (dressed or
  // edited), and as attachments only the images the user gave the bug (editEntry: bug.attach), taken
  // from the run's images folder when their content is still what their names say. Anything else
  // listed there (the agent writes plan.json too) never leaves the machine: dropped, and logged.
  function syncPlan(run, ids) {
    const plan = kit.readPlan(run.workDir);
    let dirty = false;
    for (const id of ids) {
      const bug = find(run, id);
      const entry = plan.bugs && plan.bugs[id];
      if (!bug || !entry) continue;
      if (bug.comment && entry.comment !== bug.comment) {
        entry.comment = bug.comment;
        bug.said = bug.comment;
        dirty = true;
      }
      const allowed = (bug.attach || []).map(name => imagePath(run, name)).filter(isStoredImage);
      const listed = [].concat(entry.attachments ?? []).map(String);
      const dropped = listed.filter(file => !allowed.includes(file));
      if (dropped.length) log(run, { kind: "tool-error", text: `#${id}: không gửi tệp đính kèm không phải ảnh bạn dán (hoặc đã bị đổi): ${dropped.join(", ")}` });
      const next = allowed.length ? allowed : undefined;
      if (JSON.stringify(entry.attachments) === JSON.stringify(next)) continue;
      if (next) entry.attachments = next; else delete entry.attachments;
      dirty = true;
    }
    if (dirty) kit.writePlan(run.workDir, plan);
  }

  async function applyIds(run, ids) {
    if (!ids.length) return [];
    syncPlan(run, ids);
    step(run, `Đang cập nhật Bugzilla cho ${ids.length} bug…`);
    const results = await serial(() => kit.apply(run.workDir, ids));
    for (const r of results) {
      const bug = find(run, r.id);
      if (bug && r.result !== "error") {
        bug.applied = { action: bug.action, comment: bug.comment, result: r.result, after: r.after || "", at: Date.now(), attached: r.attached || 0 };
      }
      log(run, { kind: r.result === "error" ? "tool-error" : "step", text: describe(r) });
    }
    return results;
  }

  // Runs fn with the run shown as "applying", then puts the run back where it stands.
  async function busy(run, fn) {
    const before = run.status;
    setStatus(run, "applying");
    try {
      return await fn();
    } finally {
      setStatus(run, RESTING.has(before) ? restingStatus(run) : before);
    }
  }

  // Uploaded images go into the run's work dir: inside the agent's allowed dirs, and kept with the run.
  function copyImages(run, names) {
    const files = uploads.resolve(names);
    if (!files.length) return [];
    const dir = path.join(run.workDir, "images");
    fs.mkdirSync(dir, { recursive: true });
    return files.map(file => {
      const target = path.join(dir, path.basename(file));
      // The agent can write in the work dir: a file there under this name is not trusted as is.
      if (!isStoredImage(target)) fs.copyFileSync(file, target);
      return target;
    });
  }

  // The comment an edit leaves: the one typed, else the plan's or the run's. 400 when there is none.
  function editedText(plan, bug, comment) {
    const entry = (plan.bugs || {})[bug.id] || {};
    const text = comment == null ? String(entry.comment || bug.comment || "").trim() : String(comment).trim();
    if (!text) throw new HttpError(400, `Bug ${bug.id} cần comment cho tester.`);
    return text;
  }

  // The user's edit of a decision goes into plan.json as well, so the next merge keeps it. The images
  // given with it become the bug's attachments (bug.attach), the only ones syncPlan lets through.
  function editEntry(run, bug, { comment, images } = {}) {
    const plan = kit.readPlan(run.workDir);
    plan.bugs = plan.bugs || {};
    const entry = { ...(plan.bugs[bug.id] || {}), action: bug.action };
    const text = editedText(plan, bug, comment);
    entry.comment = text;
    const files = copyImages(run, images);
    if (files.length) entry.attachments = files; else delete entry.attachments;
    plan.bugs[bug.id] = entry;
    kit.writePlan(run.workDir, plan);
    bug.comment = text;
    bug.said = text;
    if (files.length) bug.attach = files.map(file => path.basename(file)); else delete bug.attach;
  }

  // Keeps an edited NeedInfo comment on the run's record (and in plan.json, which the agent owns
  // while the run is active, so then only held copies are updated).
  function rememberComment(run, bug, text) {
    if (!text || bug.comment === text) return;
    if (bug.held) { bug.comment = text; return; }
    if (ACTIVE.has(run.status)) return;
    const plan = kit.readPlan(run.workDir);
    if (plan.bugs && plan.bugs[bug.id]) {
      plan.bugs[bug.id].comment = text;
      kit.writePlan(run.workDir, plan);
      bug.said = text;
    }
    bug.comment = text;
  }

  // Posts a NeedInfo comment (and pasted images) for a bug of the project, whatever state its runs
  // are in: it uses a plan file of its own, never a run's plan.json.
  async function sendNeedinfo(repo, bugId, { comment, images, fromRun = null } = {}) {
    const id = String(bugId);
    const hold = store.hold(repo, id);
    const rec = (fromRun && find(fromRun, id) && { run: fromRun, bug: find(fromRun, id) }) || latest(repo).get(id) || null;
    const base = hold || (rec && {
      summary: rec.bug.summary, link: rec.bug.link, server: rec.run.server, comment: rec.bug.comment,
      question: rec.bug.question, runId: rec.run.id, at: rec.bug.decidedAt || rec.run.createdAt,
      others: rec.bug.others, state: stateOf(rec.bug),
    });
    if (!base) throw new HttpError(404, `Dự án này không có bug ${id}.`);
    const text = String(comment ?? base.comment ?? "").trim();
    if (!text) throw new HttpError(400, `Bug ${id} cần nội dung comment gửi tester.`);
    if (!base.server) throw new HttpError(400, `Mình chưa biết server Bugzilla của bug ${id}.`);
    const files = uploads.resolve(images);
    const altered = files.filter(file => !isStoredImage(file)).map(file => path.basename(file));
    if (altered.length) throw new HttpError(400, `Ảnh ${altered.join(", ")} đã bị đổi trên máy: bạn dán lại ảnh nhé.`);
    const dir = store.sendDir(repo);
    // The project's plan file is written when this send's turn comes: one queued behind another
    // would otherwise find it replaced.
    const [r] = await serial(() => {
      fs.mkdirSync(dir, { recursive: true });
      kit.writePlan(dir, { server: base.server, bugs: { [id]: { action: "needinfo", comment: text, ...(files.length ? { attachments: files } : {}) } } });
      return kit.apply(dir, [id]);
    });
    const where = rec ? rec.run : null;
    if (!r || r.result === "error") {
      const message = (r && r.error) || "không cập nhật được Bugzilla";
      if (where) log(where, { kind: "tool-error", text: `#${id}: NeedInfo · ${message}` });
      throw new HttpError(502, `Bug ${id}: ${message}`);
    }
    const now = Date.now();
    const sent = { at: now, after: r.after || "", result: r.result, attached: r.attached || 0 };
    store.setHold(repo, id, { ...base, comment: text, sent }, where && where.project ? where.project.name : undefined);
    for (const run of runsOf(repo)) {
      const bug = find(run, id);
      if (!bug || bug.action !== "needinfo") continue;
      bug.applied = { action: "needinfo", comment: text, result: r.result, after: r.after || "", at: now, attached: r.attached || 0 };
      delete bug.released;
      if (!bug.handled || bug.handled === "skipped" || bug.handled === "released") bug.handled = "tester";
      if (run === where) step(run, `${describe(r)} (NeedInfo)`);
      if (ACTIVE.has(run.status)) touched(run); else refresh(run);
    }
    changed();
    return r;
  }

  // ---- the agent's permission requests (Claude Code asks; the run page has Cho phép / Bỏ qua) ----

  // A request of the agent: kept until the user answers (decide), the agent drops it or the turn ends.
  function holdApproval(run, flow, request, answer) {
    if (flow.cancelled) return answer(false);
    const id = request.requestId;
    if (!waits.has(run.id)) waits.set(run.id, new Map());
    waits.get(run.id).set(id, answer);
    run.approvals = [...(run.approvals || []), { id, tool: request.tool, text: request.text, reason: request.reason, at: Date.now() }];
    step(run, `Agent xin phép ${request.tool}: ${clip(request.text, 200)} · chờ bạn duyệt.`);
    touched(run);
    changed();
  }

  function dropApproval(run, id) {
    if (waits.has(run.id)) waits.get(run.id).delete(id);
    const left = (run.approvals || []).filter(a => a.id !== id);
    if (left.length === (run.approvals || []).length) return;
    run.approvals = left;
    touched(run);
    changed();
  }

  // The turn is over (or cancelled): its requests can no longer be answered.
  function endApprovals(run) {
    waits.delete(run.id);
    if (!(run.approvals || []).length) return;
    run.approvals = [];
    touched(run);
    changed();
  }

  // A turn, and if the agent ends it on a command it was refused (headless agy cannot ask anyone),
  // more turns of the same session told to go on without it: up to the engine's autoSkip per
  // round, then the run stops for the user as before.
  async function agentRounds(run, flow, prompt, options) {
    let skips = 0;
    for (;;) {
      try {
        return await round(run, flow, prompt, options);
      } catch (error) {
        const engine = run.options.engine || cfg.engine;
        const most = Math.max(0, Number((cfg.engines[engine] || {}).autoSkip) || 0);
        if (!error.stop || error.stop.reason !== "denied" || flow.cancelled) throw error;
        if (skips >= most) {
          if (skips) error.message += ` (Mình đã tự bỏ qua ${skips} lệnh bị chặn trước đó.)`;
          throw error;
        }
        skips += 1;
        step(run, `Agent bị chặn lệnh: ${clip(error.refused, 200)}. Mình cho agent làm tiếp, bỏ qua lệnh đó (lần ${skips}/${most}).`);
        prompt = skipPrompt({ workDir: run.workDir, refused: error.refused || "(not shown)" });
        options = { ...options, resume: (run.sessions || {})[engine] || run.sessionId, kind: "skip", task: `Bỏ qua lệnh bị chặn: ${error.refused}` };
      }
    }
  }

  // One agent turn of a flow. kind: "first" | "answers" | "continue" | "skip"; each turn is kept in run.turns
  // (engine, model, outcome) and each engine's session in run.sessions, so a later turn can go on
  // from it. bugs: what the turn works on, the run's own (run.working) until it ends; the callers
  // made sure no other run has them. A cancelled flow's turn stops and changes nothing more.
  async function round(run, flow, prompt, { resume = null, kind, task = "", bugs = run.bugs.filter(b => !b.held).map(b => b.id) }) {
    if (flow.cancelled) throw new HttpError(409, "cancelled");
    const taken = claims(run, bugs);
    if (taken.length) throw new HttpError(409, `Hiện ${busyText(taken)}: bạn đợi lượt đó xong rồi bấm Làm tiếp nhé.`);
    run.working = bugs.map(String);
    run.round += 1;
    const engine = run.options.engine || cfg.engine;
    const model = run.options.model || "";
    const fullAccess = Boolean(run.options.fullAccess);
    const turn = { round: run.round, kind, engine, model, effort: run.options.effort || "", task, prompt, resumed: Boolean(resume), at: Date.now(), outcome: "running", ...(fullAccess ? { fullAccess } : {}) };
    run.turns = [...(run.turns || []), turn];
    run.sessions = run.sessions || {};
    setStatus(run, "fixing");
    const who = `${engine}${model ? " · " + model : ""}`;
    step(run, (kind === "continue" ? `Vòng ${run.round}: ${who} làm tiếp${resume ? " (nối tiếp phiên cũ)" : " (phiên mới, nhận bàn giao)"}…`
      : kind === "skip" ? `Vòng ${run.round}: ${who} làm tiếp phiên cũ, không chạy lệnh bị chặn…`
        : resume ? `Vòng ${run.round}: mình sửa tiếp theo câu trả lời của bạn…` : "Vòng 1: mình đang phân loại và sửa bug…")
      + (fullAccess ? " Toàn quyền: agent không hỏi gì." : ""));
    const overrides = {};
    if (model) overrides.model = model;
    if (run.options.effort) overrides.effort = run.options.effort;
    const errors = [];
    let res, child = null;
    try {
      res = await engines.run(engine, {
        cwd: run.project.path, prompt, resume, workDir: run.workDir, overrides, fullAccess,
        addDirs: [cfg.skillDir, run.workDir],
        onSpawn: spawned => { child = spawned; children.set(run.id, spawned); },
        onApproval: (request, answer) => holdApproval(run, flow, request, answer),
        onEvent: event => {
          if (event.kind === "session") {
            run.sessionId = event.sessionId;
            run.sessions[engine] = event.sessionId;
            turn.sessionId = event.sessionId;
            step(run, `Phiên của agent: ${event.sessionId}${event.model ? " · " + event.model : ""}`);
          } else if (event.kind === "approval-cancel") {
            dropApproval(run, event.requestId);
          } else {
            if (event.kind === "tool-error" || event.kind === "stderr") errors.push(event.text);
            log(run, event);
          }
        },
      });
    } catch (error) {
      turn.outcome = flow.cancelled ? "cancelled" : "error";
      error.stop = { reason: "error", engine, model, at: Date.now() };
      throw error;
    } finally {
      if (children.get(run.id) === child) children.delete(run.id);
      turn.endedAt = Date.now();
      // After a cancel, a continue may hold these already.
      if (!flow.cancelled) { run.working = null; endApprovals(run); }
    }
    if (flow.cancelled) { turn.outcome = "cancelled"; throw new HttpError(409, "cancelled"); }
    if (res.sessionId) { run.sessionId = res.sessionId; run.sessions[engine] = res.sessionId; turn.sessionId = res.sessionId; }
    // An agy account without auto runs the default mode: edits still go through (write_file rules),
    // commands only from the allow list.
    if (res.agentMode) turn.agentMode = res.agentMode;
    if (res.agentMode && res.agentMode !== "auto" && (cfg.engines[engine] || {}).mode === "auto") {
      step(run, "Tài khoản agy đang đăng nhập chưa được Google bật chế độ auto, nên lượt này agy chạy chế độ default: vẫn sửa được file trong repo và thư mục làm việc, nhưng chỉ chạy được các lệnh trong allow list, lệnh khác sẽ bị chặn.");
    }
    if (res.result) {
      if (!res.result.isError) run.summary = res.result.text || run.summary;
      run.costUsd = Number(((run.costUsd || 0) + (res.result.costUsd || 0)).toFixed(4));
      run.tokens = (run.tokens || 0) + (res.result.tokens || 0);
    }
    // A turn that ends in an error result failed too, even with exit code 0 (its decisions are not
    // applied: the next turn finishes them).
    if ((res.code !== 0 && !(res.result && !res.result.isError)) || (res.result && res.result.isError)) {
      // A headless agent that needed an approval it could not ask for (agy ends the turn there).
      if (res.result && res.result.subtype === "denied") {
        turn.outcome = "denied";
        const error = new Error(`Agent (${who}) bị chặn giữa chừng: chạy ngầm không xin duyệt được nên lệnh này bị từ chối và cả lượt dừng: ${clip(res.result.denied, 240)}. Bạn thêm allow rule cho lệnh đó (engines.${engine}.allow trong config.json, xem README) hoặc chọn Toàn quyền, rồi bấm Làm tiếp nhé.`);
        error.stop = { reason: "denied", engine, model, at: Date.now() };
        error.refused = String(res.result.denied || "");
        throw error;
      }
      const subtype = res.result && res.result.subtype && res.result.subtype !== "success" ? res.result.subtype + " " : "";
      const said = clip([res.result && res.result.isError ? subtype + (res.result.text || "") : "", ...errors.slice(-2)].join(" "), 600);
      const limit = LIMIT.test(said);
      turn.outcome = limit ? "limit" : "error";
      // Claude Code writes "…usage limit reached|<unix time it resets>".
      const reset = /\|(\d{10})\b/.exec(said);
      const resetText = reset ? ` (mở lại lúc ${new Date(Number(reset[1]) * 1000).toLocaleString("vi-VN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })})` : "";
      const error = new Error(limit
        ? `Agent hết lượt dùng / token (${who}): ${clip(said.replace(/\|\d{10}\b/, ""), 240)}${resetText}`
        : `Agent dừng (mã ${res.code}${res.signal ? ", " + res.signal : ""})${said ? ": " + clip(said, 240) : ""}. Bạn xem nhật ký để biết lý do nhé.`);
      error.stop = { reason: limit ? "limit" : "error", engine, model, at: Date.now() };
      throw error;
    }
    turn.outcome = "ok";
  }

  // After an agent round: read decisions, apply the clear ones (unless the run is in manual mode),
  // then wait for the user or finish.
  async function settle(run, answeredIds = []) {
    mergePlan(run);
    for (const id of answeredIds) {
      const bug = find(run, id);
      if (bug && QUESTION_ACTIONS.has(bug.action)) bug.handled = null; // still unclear: ask again
    }
    const pending = run.bugs.filter(b => !b.action).map(b => b.id);
    if (pending.length) step(run, `Chưa có quyết định cho: ${pending.join(", ")}`);
    syncHolds(run);
    if (run.options.autoApply) {
      const ids = readyToApply(run);
      if (ids.length) {
        setStatus(run, "applying");
        await applyIds(run, ids);
      }
    }
    const status = restingStatus(run);
    setStatus(run, status);
    step(run, status === "waiting" ? `Có ${waitingBugs(run).length} bug cần bạn trả lời.`
      : status === "review" ? `Mình dừng lại chờ bạn duyệt chuyển trạng thái ${readyToApply(run).length} bug trên Bugzilla.`
        : "Đã hoàn tất.");
    refreshProject(repoOf(run), run); // older runs' questions on these bugs are history now
  }

  function fail(run, error, flow) {
    if (flow.cancelled) return save(run, true); // cancel() set the run straight; a continue may own it now
    run.working = null;
    const turn = (run.turns || []).at(-1);
    if (turn && turn.outcome === "running") turn.outcome = "error";
    run.stopped = error.stop || null;
    step(run, `Có lỗi: ${error.message}`);
    setStatus(run, "error", { error: error.message });
  }

  // A run whose agent stopped can go on: same or another engine/model (see continuePrompt).
  const canContinue = run => ["error", "cancelled", "interrupted"].includes(run.status)
    && Boolean(run.project) && run.bugs.length > 0 && run.round >= 1;

  function sessionsOf(run) {
    const sessions = { ...(run.sessions || {}) };
    const current = run.options.engine || cfg.engine;
    if (run.sessionId && !sessions[current]) sessions[current] = run.sessionId; // runs from before run.sessions
    return sessions;
  }

  // How a continue turn on `engine` keeps the context, and the prompt it gets.
  function handoff(run, engine, text, images) {
    const current = run.options.engine || cfg.engine;
    const sessions = sessionsOf(run);
    const mode = engine === current && run.sessionId ? "resume" : sessions[engine] ? "rejoin" : "new";
    const last = (run.turns || []).at(-1);
    const previous = last ? `${last.engine}${last.model ? " · " + last.model : ""}` : current;
    const reason = run.stopped && run.stopped.reason === "limit" ? "out of tokens / usage limit"
      : run.stopped && run.stopped.reason === "denied" ? "a command was refused: it needed an approval headless mode cannot give; the allow rules may have changed since"
      : run.status === "cancelled" ? "cancelled by the user" : run.status === "interrupted" ? "the server restarted" : "it stopped with an error";
    const plan = fs.existsSync(path.join(run.workDir, "plan.json")) ? kit.readPlan(run.workDir) : { bugs: {} };
    const entries = Object.entries(plan.bugs || {});
    const notes = clip(run.log.filter(e => e.kind === "text" && (!last || e.round === last.round)).slice(-3).map(e => e.text).join(" "), 600);
    return {
      mode,
      resume: mode === "resume" ? run.sessionId : mode === "rejoin" ? sessions[engine] : null,
      decided: entries.filter(([, e]) => e && e.action).length, total: entries.length,
      prompt: continuePrompt({
        mode, skillDir: cfg.skillDir, workDir: run.workDir, request: run.request, previous, reason, voice: voiceOn(run), python: pythonCommand(cfg.python).label,
        decided: entries.filter(([, e]) => e && e.action).map(([id]) => id),
        undecided: entries.filter(([, e]) => !e || !e.action).map(([id]) => id),
        answers: run.bugs.filter(b => b.userAnswer || (b.userImages || []).length).map(b => ({
          id: b.id, text: b.userAnswer || "(see the images)", images: (b.userImages || []).map(name => imagePath(run, name)),
        })),
        requestImages: (run.images || []).map(name => imagePath(run, name)),
        notes, text, images,
      }),
    };
  }

  async function pipeline(run, flow) {
    try {
      step(run, "Đang tải bug từ Bugzilla…");
      let work, child = null;
      fetching += 1;
      try {
        // Cancel stops the script too (children), and Bugzilla counts as in use until it has exited.
        work = await kit.fetch(run.link, run.workDir, { onSpawn: spawned => { child = spawned; children.set(run.id, spawned); } });
      } finally {
        fetching -= 1;
        if (child && children.get(run.id) === child) children.delete(run.id);
      }
      if (flow.cancelled) return;
      run.server = work.server;
      run.skipped = work.skipped;
      run.bugs = work.bugs.map(b => ({ ...b, action: "", comment: "", question: "", applied: null, handled: null }));
      step(run, `Có ${run.bugs.length} bug cần xử lý, bỏ qua ${run.skipped.length}.`);
      if (!run.bugs.length) return setStatus(run, "done", { summary: "Không có bug nào cần xử lý." });
      await ensureProject(run);
      if (flow.cancelled) return;
      // From here to round() setting "fixing", one tick: no other run can take these bugs meanwhile.
      const { held, news } = holdBack(run);
      const taken = takeOut(run);
      setAside(run, held, taken);
      if (news.length) step(run, `Có thông tin mới cho bug NeedInfo ${news.join(", ")}: mình xử lý lại.`);
      if (held.length) step(run, `Giữ lại ${held.length} bug NeedInfo chưa có thông tin mới, không đưa cho agent: ${held.join(", ")}.`);
      if (taken.length) step(run, `Hiện ${busyText(taken)}: để lượt đó lo, lượt này không động vào.`);
      const own = run.bugs.filter(b => !b.held).map(b => b.id);
      if (own.length) {
        const images = (run.images || []).map(name => imagePath(run, name));
        await agentRounds(run, flow, firstPrompt({ skillDir: cfg.skillDir, workDir: run.workDir, request: run.request, images, news, voice: voiceOn(run), python: pythonCommand(cfg.python).label }), { kind: "first", task: run.request, bugs: own });
      } else if (!run.bugs.length) {
        return setStatus(run, "done", { summary: `Mọi bug trong link đều đang có lượt khác sửa (${busyText(taken)}): lượt này không cần làm gì.` });
      } else {
        step(run, `${taken.length ? "Các bug còn lại" : "Mọi bug"} đều đang chờ thông tin (NeedInfo): lượt này không cần làm gì.`);
      }
      await settle(run);
    } catch (error) {
      fail(run, error, flow);
    }
  }

  async function ensureProject(run) {
    const products = [...new Set(run.bugs.map(b => b.product).filter(Boolean))];
    const map = await kit.productMap();
    if (!run.project) {
      const mapped = products.map(p => map[p]).find(m => m && m.repo);
      if (mapped) run.project = { name: path.basename(mapped.repo), path: mapped.repo };
    }
    if (!run.project) throw new Error(`Mình chưa biết repo cho product "${products.join(", ")}": bạn chọn dự án rồi chạy lại nhé.`);
    for (const product of products) {
      if (map[product]) continue;
      await kit.mapProduct(product, run.project.path);
      step(run, `Đã ghi nhớ: product "${product}" → ${run.project.path}`);
    }
    step(run, `Repo: ${run.project.path}`);
    changed();
  }

  function repoFromKey(key) {
    for (const run of runs.values()) if (run.project && projectKey(run.project.path) === key) return run.project.path;
    const entry = store.find(key);
    if (entry) return entry.path;
    throw new HttpError(404, "Không tìm thấy dự án.");
  }

  // ---- disk -----------------------------------------------------------------------------------

  function sizeOf(run) {
    const cached = sizes.get(run.id);
    if (cached && cached.updatedAt === run.updatedAt && cached.compactedAt === run.compactedAt && Date.now() - cached.at < 30000) return cached;
    const dir = path.join(runsDir, run.id);
    const entry = { size: dirSize(dir), media: freeableSize(dir), at: Date.now(), updatedAt: run.updatedAt, compactedAt: run.compactedAt };
    sizes.set(run.id, entry);
    return entry;
  }

  // Frees a run: downloaded attachments, video sheets and the full log go; decisions stay.
  function compactRun(run) {
    const dir = path.join(runsDir, run.id);
    const before = dirSize(dir);
    compactRunDir(dir);
    run.log = (run.log || []).filter(e => e.kind === "step" || e.kind === "result");
    run.compactedAt = Date.now();
    sizes.delete(run.id);
    save(run, true);
    emit(run, "state", run);
    return Math.max(0, before - dirSize(dir));
  }

  function removeRun(run) {
    clearTimeout(saveTimers.get(run.id));
    saveTimers.delete(run.id);
    run.deleted = true;
    runs.delete(run.id);
    sizes.delete(run.id);
    flows.delete(run.id);
    fs.rmSync(path.join(runsDir, run.id), { recursive: true, force: true });
    emit(run, "deleted", { id: run.id, key: run.project ? projectKey(run.project.path) : null });
    subscribers.delete(run.id);
    const repo = repoOf(run);
    if (!repo) return;
    // Holds keep their own copy of what they need; they just point at another run now.
    const lat = latest(repo);
    for (const [id, hold] of Object.entries(store.holds(repo))) {
      if (hold.runId === run.id) store.setHold(repo, id, { ...hold, runId: lat.has(id) ? lat.get(id).run.id : null });
    }
    refreshProject(repo); // an older run's question may count again
  }

  function autoCleanup() {
    const rules = cfg.cleanup || {};
    const now = Date.now();
    let count = 0;
    for (const run of [...runs.values()]) {
      if (ACTIVE.has(run.status)) continue;
      const age = now - (run.updatedAt || run.createdAt);
      if (rules.deleteAfterDays > 0 && age > rules.deleteAfterDays * DAY) { removeRun(run); count += 1; }
      else if (rules.compactAfterDays > 0 && FINISHED.has(run.status) && !run.compactedAt && age > rules.compactAfterDays * DAY) { compactRun(run); count += 1; }
    }
    if (rules.uploadsAfterDays > 0) uploads.gc(rules.uploadsAfterDays);
    if (count) changed();
  }

  // After a restart the agent or fetch of an active run is gone; a Bugzilla update ended either way.
  for (const run of runs.values()) {
    if (run.status === "applying") run.status = restingStatus(run);
    else if (ACTIVE.has(run.status)) run.status = "interrupted";
    run.working = null; // no agent survives a restart, nor its requests
    run.approvals = [];
    for (const turn of run.turns || []) if (turn.outcome === "running") turn.outcome = "interrupted";
  }
  try { autoCleanup(); } catch (error) { console.warn("Dọn dữ liệu tự động lỗi:", error.message); }
  setInterval(() => { try { autoCleanup(); } catch { /* next time */ } }, 6 * 3600 * 1000).unref();

  // ---- views ----------------------------------------------------------------------------------

  function summary(run, lat = latest(repoOf(run))) {
    const counts = {};
    for (const b of run.bugs) counts[b.action || ""] = (counts[b.action || ""] || 0) + 1;
    const { size, media } = sizeOf(run);
    return {
      id: run.id, createdAt: run.createdAt, updatedAt: run.updatedAt, status: run.status, link: run.link,
      project: run.project, key: run.project ? projectKey(run.project.path) : null, bugCount: run.bugs.length,
      waiting: waitingBugs(run, lat).length, pendingApply: readyToApply(run, lat).length,
      held: run.bugs.filter(b => b.held).length, counts, costUsd: run.costUsd || 0, tokens: run.tokens || 0,
      size, media, compactedAt: run.compactedAt || 0, autoApply: run.options.autoApply !== false, testerVoice: voiceOn(run), engine: run.options.engine,
      fullAccess: Boolean(run.options.fullAccess), approvals: (run.approvals || []).length,
    };
  }

  const byNewest = (a, b) => b.createdAt - a.createdAt;
  const total = (list, field) => list.reduce((n, x) => n + (Number(x[field]) || 0), 0);

  return {
    list() {
      return [...runs.values()].sort(byNewest).map(r => summary(r));
    },

    // Bugzilla is in use with the saved account: bugs being fetched, or updates queued or running.
    // Signing in or out waits for that.
    bugzillaBusy() {
      return updating > 0 || fetching > 0 || [...runs.values()].some(r => r.status === "fetching" || r.status === "applying");
    },

    get(id) {
      const run = runs.get(id);
      if (!run) throw new HttpError(404, "Không tìm thấy lượt chạy này.");
      return run;
    },

    // A run as the run page needs it: every bug with what can be done with it now.
    view(run) {
      const lat = latest(repoOf(run));
      const holds = run.project ? store.holds(run.project.path) : {};
      const { size, media } = sizeOf(run);
      const resumable = canContinue(run);
      const plan = resumable && fs.existsSync(path.join(run.workDir, "plan.json")) ? kit.readPlan(run.workDir) : null;
      const lastTurn = (run.turns || []).at(-1);
      return {
        ...run,
        key: run.project ? projectKey(run.project.path) : null,
        pendingApply: readyToApply(run, lat).length,
        size, media,
        sessions: sessionsOf(run),
        // What the "continue" form needs: how far plan.json got, and a prompt to start from.
        resume: resumable ? {
          reason: run.stopped ? run.stopped.reason : run.status,
          decided: plan ? Object.values(plan.bugs || {}).filter(e => e && e.action).length : 0,
          total: plan ? Object.keys(plan.bugs || {}).length : run.bugs.length,
          text: lastTurn && lastTurn.kind === "answers"
            ? "Làm tiếp theo các câu trả lời của tôi ở vòng trước: sửa, kiểm tra rồi ghi quyết định vào plan.json."
            : "Làm tiếp phần còn dang dở: triage và sửa các bug chưa có quyết định trong plan.json, kiểm tra lại rồi ghi quyết định.",
        } : null,
        bugs: run.bugs.map(bug => {
          const newer = newerDecision(run, bug, lat);
          const hold = holds[bug.id] || null;
          return { ...bug, state: bugState(run, bug, hold, newer), hold, newer: newer ? { runId: newer.run.id, action: newer.bug.action, at: newer.at } : null };
        }),
      };
    },

    overview() {
      const groups = new Map();
      const group = (repo, name) => {
        const key = projectKey(repo);
        if (!groups.has(key)) groups.set(key, { key, name, path: repo, runs: [] });
        return groups.get(key);
      };
      for (const run of runs.values()) if (run.project) group(run.project.path, run.project.name).runs.push(run);
      for (const entry of store.all()) if (Object.keys(entry.holds).length) group(entry.path, entry.name);
      const projects = [...groups.values()].map(g => {
        const lat = latest(g.path);
        const list = g.runs.sort(byNewest).map(r => summary(r, lat));
        // A NeedInfo still asked in a waiting run counts once, as a question.
        const holds = Object.entries(store.holds(g.path))
          .filter(([id, hold]) => { const rec = lat.get(id); return !rec || bugState(rec.run, rec.bug, hold, null) !== "question"; })
          .map(([, hold]) => hold);
        return {
          key: g.key, name: g.name, path: g.path, runs: list.length, recent: list.slice(0, 8),
          active: list.some(r => ACTIVE.has(r.status)), waiting: total(list, "waiting"),
          pendingApply: total(list.filter(r => !ACTIVE.has(r.status)), "pendingApply"),
          approvals: total(list, "approvals"), // the agent's permission requests waiting for the user
          holds: holds.filter(h => !h.sent).length, sent: holds.filter(h => h.sent).length, bugs: lat.size,
          lastAt: Math.max(0, ...list.map(r => r.updatedAt || r.createdAt), ...holds.map(h => h.at || 0)),
          size: total(list, "size"),
        };
      }).sort((a, b) => b.lastAt - a.lastAt);
      const all = [...runs.values()].map(r => summary(r));
      const freeable = all.filter(r => FINISHED.has(r.status) && !r.compactedAt);
      const uploaded = uploads.size();
      return {
        projects,
        orphans: all.filter(r => !r.project).sort(byNewest),
        storage: {
          total: total(all, "size") + uploaded, runs: all.length, uploads: uploaded,
          freeable: { runs: freeable.length, size: total(freeable, "media") },
        },
        cleanup: cfg.cleanup,
      };
    },

    // A project page: its runs, the newest decision on every bug it has seen, and its holds.
    async project(key) {
      const repo = repoFromKey(key);
      const lat = latest(repo);
      const holds = store.holds(repo);
      const list = runsOf(repo).sort(byNewest).map(r => summary(r, lat));
      const bugs = [...lat.values()].map(({ run, bug, at }) => ({
        id: bug.id, summary: bug.summary, link: bug.link, component: bug.component, severity: bug.severity,
        status: bug.status, resolution: bug.resolution, action: bug.action, comment: bug.comment, question: bug.question,
        applied: bug.applied, handled: bug.handled, held: bug.held || null, userAnswer: bug.userAnswer || "",
        decidedAt: at, runId: run.id, runAt: run.createdAt, runStatus: run.status,
        state: bugState(run, bug, holds[bug.id] || null, null), hold: holds[bug.id] || null,
      }));
      for (const [id, hold] of Object.entries(holds)) {
        if (lat.has(id)) continue; // the runs that knew this bug were deleted; the hold still works
        bugs.push({ id, summary: hold.summary, link: hold.link, action: "needinfo", comment: hold.comment, question: hold.question,
          applied: null, decidedAt: hold.at, runId: null, state: hold.sent ? "sent" : "needinfo", hold });
      }
      bugs.sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0) || Number(b.id) - Number(a.id));
      const map = await kit.productMap();
      const first = runsOf(repo)[0];
      const entry = store.find(key);
      return {
        key, name: first ? first.project.name : entry.name, path: repo, exists: fs.existsSync(repo),
        branch: fs.existsSync(repo) ? branchOf(repo) : "",
        products: Object.entries(map).filter(([, v]) => v && v.repo === repo).map(([p]) => p),
        runs: list, bugs, size: total(list, "size"), media: total(list.filter(r => FINISHED.has(r.status) && !r.compactedAt), "media"),
        cleanup: cfg.cleanup,
      };
    },

    async create(input = {}) {
      const link = String(input.link || "").trim();
      if (!link) throw new HttpError(400, "Bạn chưa dán link Bugzilla.");
      const account = kit.account();
      if (!account) throw new HttpError(401, "Bạn chưa đăng nhập Bugzilla.");
      const foreign = splitTargets(link).map(baseOf).find(base => base && !kit.account(base));
      if (foreign) throw new HttpError(400, `Link này thuộc Bugzilla ${foreign}, còn mình làm việc với Bugzilla ${account.server}: bạn dán link bug trên ${account.server} nhé.`);
      let project = null;
      if (String(input.project || "").trim()) {
        project = resolveProject(input.project, listProjects(cfg, await kit.productMap()));
        if (!project) throw new HttpError(400, `Không tìm thấy dự án "${input.project}" trên máy.`);
      }
      const engine = input.engine || cfg.engine;
      if (!cfg.engines[engine]) throw new HttpError(400, `Engine "${engine}" chưa được cấu hình.`);
      if (!engineAvailable(cfg.engines[engine])) throw new HttpError(400, `Không tìm thấy CLI của engine "${engine}" (${cfg.engines[engine].bin}): bạn cài đặt hoặc đặt "bin" trong config.json nhé.`);
      uploads.resolve(input.images); // a missing image fails now, before anything runs
      const id = new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + crypto.randomBytes(2).toString("hex");
      const run = {
        id, createdAt: Date.now(), updatedAt: Date.now(), link, project, request: String(input.request || ""), images: [],
        options: {
          autoApply: input.autoApply !== undefined ? Boolean(input.autoApply) : cfg.autoApply,
          testerVoice: input.testerVoice !== undefined ? Boolean(input.testerVoice) : cfg.testerVoice !== false,
          engine, model: String(input.model || ""), effort: String(input.effort || ""),
          // "Toàn quyền": the agent runs every command without asking (engines.js, per CLI). Only true
          // turns it on; a run that does not say follows config.fullAccess (on by default).
          fullAccess: input.fullAccess !== undefined ? input.fullAccess === true : cfg.fullAccess === true,
        },
        status: "fetching", round: 0, sessionId: null, workDir: path.join(runsDir, id, "work"),
        server: "", bugs: [], skipped: [], log: [], summary: "", costUsd: 0, tokens: 0, error: "",
      };
      runs.set(id, run);
      run.images = copyImages(run, input.images).map(file => path.basename(file));
      save(run, true);
      changed();
      const flow = begin(run);
      flow.done = pipeline(run, flow);
      return run;
    },

    // answers: { [bugId]: { mode: "answer" | "tester" | "skip", text, images, comment, commentImages } }
    async answer(id, answers = {}) {
      const run = this.get(id);
      if (run.status !== "waiting") throw new HttpError(409, "Lượt này không chờ bạn trả lời.");
      const entries = Object.entries(answers || {});
      for (const [, a] of entries) { uploads.resolve(a && a.images); uploads.resolve(a && a.commentImages); }
      // Answers for the agent wait only if another run is working on those very bugs.
      const taken = claims(run, entries.filter(([bugId, a]) => a && a.mode === "answer" && find(run, bugId)).map(([bugId]) => find(run, bugId).id));
      if (taken.length) throw new HttpError(409, `Hiện ${busyText(taken)}: bạn đợi lượt đó xong rồi gửi nhé.`);
      // Every answer is checked before any bug changes: a refused one loses none of the others.
      const chosen = [];
      for (const [bugId, a] of entries) {
        const bug = find(run, bugId);
        if (!a || !bug || bug.handled || !QUESTION_ACTIONS.has(bug.action)) continue;
        const text = String(a.text || "").trim();
        if (a.mode === "answer" && (text || (a.images && a.images.length))) {
          chosen.push({ mode: "answer", bug, a, text });
        } else if (a.mode === "tester" && bug.action === "needinfo") {
          const comment = String(a.comment || bug.comment || "").trim();
          if (!comment) throw new HttpError(400, `Bug ${bug.id} cần nội dung hỏi tester.`);
          chosen.push({ mode: "tester", bug, a, comment });
        } else if (a.mode === "skip") {
          chosen.push({ mode: "skip", bug });
        }
      }
      if (!chosen.length) throw new HttpError(400, "Bạn chưa trả lời bug nào.");
      const toAgent = [], toTester = [];
      for (const { mode, bug, a, text, comment } of chosen) {
        if (mode === "answer") {
          const files = copyImages(run, a.images);
          bug.handled = "answered";
          bug.userAnswer = text;
          bug.userImages = files.map(f => path.basename(f));
          toAgent.push({ id: bug.id, summary: bug.summary, text, images: files });
          if (bug.action === "needinfo" && run.project) store.dropHold(run.project.path, bug.id); // the user brought the news
        } else if (mode === "tester") {
          rememberComment(run, bug, comment);
          toTester.push({ id: bug.id, comment, images: a.commentImages || [] });
        } else {
          bug.handled = "skipped";
        }
      }
      // Claimed now: the NeedInfo sends go first, and no new run may take these bugs meanwhile.
      if (toAgent.length) run.working = toAgent.map(a => a.id);
      save(run, true);
      changed();
      const flow = begin(run);
      flow.done = (async () => {
        try {
          if (toTester.length) setStatus(run, "applying");
          for (const t of toTester) {
            try {
              await sendNeedinfo(run.project.path, t.id, { comment: t.comment, images: t.images, fromRun: run });
            } catch (error) {
              step(run, `#${t.id}: chưa gửi được NeedInfo · ${error.message}`);
            }
          }
          if (toAgent.length) {
            await agentRounds(run, flow, answersPrompt({ workDir: run.workDir, answers: toAgent }), {
              resume: run.sessionId, kind: "answers", task: toAgent.map(a => `Bug ${a.id}: ${a.text || "(ảnh)"}`).join("\n"), bugs: toAgent.map(a => a.id),
            });
            await settle(run, toAgent.map(a => a.id));
          } else {
            await settle(run);
          }
        } catch (error) {
          fail(run, error, flow);
        }
      })();
      return run;
    },

    // Applies every decided bug not on Bugzilla yet; edits = { [bugId]: { comment, images } }.
    async apply(id, { edits } = {}) {
      const run = this.get(id);
      if (ACTIVE.has(run.status)) throw new HttpError(409, "Lượt này đang chạy.");
      const edited = Object.entries(edits || {}).map(([bugId, edit]) => [find(run, bugId), edit || {}])
        .filter(([bug]) => bug && READY_ACTIONS.has(bug.action) && needsApply(bug));
      // Checked first: a refused edit leaves the others as they were too.
      const plan = kit.readPlan(run.workDir);
      for (const [bug, edit] of edited) { editedText(plan, bug, edit.comment); uploads.resolve(edit.images); }
      for (const [bug, edit] of edited) editEntry(run, bug, edit);
      const ids = readyToApply(run);
      if (!ids.length) throw new HttpError(400, "Không còn bug nào cần chuyển trạng thái.");
      (async () => {
        try {
          await busy(run, async () => { await applyIds(run, ids); syncHolds(run); });
        } catch (error) {
          step(run, `Lỗi khi cập nhật Bugzilla: ${error.message}`);
        }
        refreshProject(repoOf(run), run);
      })();
      return run;
    },

    // One bug: its decision (FIXED/LATER/WONTFIX…) or its NeedInfo, with the comment as edited.
    async applyBug(id, bugId, body = {}) {
      const run = this.get(id);
      const bug = find(run, bugId);
      if (!bug) throw new HttpError(404, `Lượt này không có bug ${bugId}.`);
      if (bug.action === "needinfo") {
        if (!run.project) throw new HttpError(400, "Lượt này chưa gắn dự án.");
        rememberComment(run, bug, String(body.comment || "").trim());
        return sendNeedinfo(run.project.path, bug.id, { comment: body.comment, images: body.images, fromRun: run });
      }
      if (!READY_ACTIONS.has(bug.action)) throw new HttpError(400, `Bug ${bug.id} chưa có quyết định để chuyển trạng thái.`);
      if (ACTIVE.has(run.status)) throw new HttpError(409, "Lượt này đang chạy, bạn thử lại sau nhé.");
      if (newerDecision(run, bug)) throw new HttpError(409, `Bug ${bug.id} đã được xử lý ở một lượt mới hơn.`);
      editEntry(run, bug, body);
      const [r] = await busy(run, async () => {
        const results = await applyIds(run, [bug.id]);
        syncHolds(run);
        return results;
      });
      refreshProject(repoOf(run), run);
      if (!r || r.result === "error") throw new HttpError(502, `Bug ${bug.id}: ${(r && r.error) || "không cập nhật được Bugzilla"}`);
      return r;
    },

    sendNeedinfo(key, bugId, body = {}) {
      const repo = repoFromKey(key);
      const fromRun = body.runId && runs.has(body.runId) && repoOf(runs.get(body.runId)) === repo ? runs.get(body.runId) : null;
      const bug = fromRun && find(fromRun, bugId);
      if (bug) rememberComment(fromRun, bug, String(body.comment || "").trim());
      return sendNeedinfo(repo, bugId, { comment: body.comment, images: body.images, fromRun });
    },

    // The agent may take the bug again in the next run of the project.
    release(key, bugId) {
      const repo = repoFromKey(key);
      const id = String(bugId);
      const dropped = store.dropHold(repo, id);
      const now = Date.now();
      for (const run of runsOf(repo)) {
        const bug = find(run, id);
        if (!bug || bug.action !== "needinfo" || bug.handled === "answered") continue;
        bug.released = now;
        if (!bug.handled) bug.handled = "released";
        if (ACTIVE.has(run.status)) touched(run); else refresh(run);
      }
      changed();
      return { id, released: dropped };
    },

    // After the agent stopped (out of tokens, an error, a cancel or a restart): one more turn with the
    // engine/model the user picked and the prompt they wrote. dryRun returns the prompt only.
    async continueRun(id, body = {}) {
      const run = this.get(id);
      if (ACTIVE.has(run.status)) throw new HttpError(409, "Lượt này đang chạy rồi.");
      if (!canContinue(run)) throw new HttpError(409, "Lượt này không làm tiếp được: bạn bấm Chạy lại nhé.");
      const engine = String(body.engine || run.options.engine || cfg.engine);
      if (!cfg.engines[engine]) throw new HttpError(400, `Engine "${engine}" chưa được cấu hình.`);
      if (!engineAvailable(cfg.engines[engine])) throw new HttpError(400, `Không tìm thấy CLI của engine "${engine}" (${cfg.engines[engine].bin}).`);
      const text = String(body.text || "").trim();
      const names = uploads.resolve(body.images).map(file => path.basename(file));
      if (body.dryRun) {
        const { mode, prompt, decided, total } = handoff(run, engine, text, names.map(name => imagePath(run, name)));
        return { mode, prompt, decided, total };
      }
      // A continue turn may touch any bug of the run: it waits while another run works on one of them.
      const own = run.bugs.filter(b => !b.held).map(b => b.id);
      const taken = claims(run, own);
      if (taken.length) throw new HttpError(409, `Hiện ${busyText(taken)}: bạn đợi lượt đó xong rồi làm tiếp nhé.`);
      const images = copyImages(run, body.images);
      const { mode, resume, prompt } = handoff(run, engine, text, images);
      run.sessions = sessionsOf(run);
      run.options = { ...run.options, engine, model: String(body.model || ""), effort: String(body.effort || ""),
        ...(body.fullAccess !== undefined ? { fullAccess: body.fullAccess === true } : {}) };
      run.stopped = null;
      run.error = "";
      const answered = run.bugs.filter(b => b.handled === "answered").map(b => b.id);
      // Just cancelled: that flow's agent may still be exiting. The run is at work (and its bugs
      // claimed) from now on; the turn starts once the cancelled flow has ended.
      const previous = flows.get(run.id);
      const flow = begin(run);
      run.working = own;
      setStatus(run, "fixing");
      step(run, `OK, mình làm tiếp với ${engine}${run.options.model ? " · " + run.options.model : ""}: ${mode === "resume" ? "nối tiếp phiên cũ" : mode === "rejoin" ? "nối tiếp phiên cũ của engine này" : "phiên mới nhận bàn giao"}.`);
      flow.done = (async () => {
        try {
          if (previous) await previous.done;
          await agentRounds(run, flow, prompt, { resume, kind: "continue", task: text, bugs: own });
          await settle(run, answered);
        } catch (error) {
          fail(run, error, flow);
        }
      })();
      return run;
    },

    // The user's answer to a permission request of the agent: allow runs that one call, skip refuses it
    // and the agent goes on without it.
    decide(id, requestId, allow) {
      const run = this.get(id);
      const key = String(requestId || "");
      const item = (run.approvals || []).find(a => a.id === key);
      const answer = waits.has(run.id) ? waits.get(run.id).get(key) : null;
      if (!item || !answer) throw new HttpError(409, "Yêu cầu này không còn chờ nữa (agent đã thôi hỏi hoặc lượt đã dừng).");
      waits.get(run.id).delete(key);
      run.approvals = run.approvals.filter(a => a !== item);
      answer(allow === true);
      step(run, `${allow === true ? "Bạn cho phép" : "Bạn bỏ qua"} ${item.tool}: ${clip(item.text, 200)}`);
      touched(run);
      changed();
      return run;
    },

    cancel(id) {
      const run = this.get(id);
      if (!ACTIVE.has(run.status)) throw new HttpError(409, "Lượt này không chạy.");
      // A Bugzilla update runs to its end: stopped half way, a bug could be left half updated.
      if (run.status === "applying") throw new HttpError(409, "Mình đang cập nhật Bugzilla, việc này không dừng giữa chừng được: bạn đợi giây lát nhé.");
      const flow = flows.get(id);
      if (flow) flow.cancelled = true;
      run.working = null;
      waits.delete(id);
      run.approvals = [];
      setStatus(run, "cancelled");
      const child = children.get(id);
      if (child) {
        stopProcess(child);
        // An agent that ignores SIGTERM is killed outright: a continue waits for it to exit.
        setTimeout(() => stopProcess(child, { force: true }), KILL_AFTER).unref();
      }
      step(run, "Đã huỷ.");
      return run;
    },

    compact(id) {
      const run = this.get(id);
      if (ACTIVE.has(run.status)) throw new HttpError(409, "Lượt này đang chạy.");
      const freed = compactRun(run);
      changed();
      return { id, freed };
    },

    remove(id) {
      const run = this.get(id);
      if (ACTIVE.has(run.status)) throw new HttpError(409, "Lượt này đang chạy: bạn huỷ trước rồi xoá nhé.");
      const freed = sizeOf(run).size;
      removeRun(run);
      changed();
      return { id, freed };
    },

    // mode "compact": free finished runs; "delete": delete runs. key limits it to one project.
    cleanup({ key = null, mode = "compact", olderThanDays = 0 } = {}) {
      if (mode !== "compact" && mode !== "delete") throw new HttpError(400, 'mode phải là "compact" hoặc "delete".');
      const cutoff = Date.now() - Math.max(0, Number(olderThanDays) || 0) * DAY;
      let count = 0, freed = 0;
      for (const run of [...runs.values()]) {
        if (key && (!run.project || projectKey(run.project.path) !== key)) continue;
        if (ACTIVE.has(run.status) || (run.updatedAt || run.createdAt) > cutoff) continue;
        if (mode === "delete") { freed += sizeOf(run).size; removeRun(run); count += 1; }
        else if (FINISHED.has(run.status) && !run.compactedAt) { freed += compactRun(run); count += 1; }
      }
      if (count) changed();
      return { count, freed };
    },

    runImage(id, name) {
      const run = this.get(id);
      if (!IMAGE_NAME.test(String(name))) return null;
      const file = imagePath(run, name);
      return fs.existsSync(file) ? { path: file, type: imageType(name) } : null;
    },

    uploads,

    subscribe(id, fn) {
      if (!subscribers.has(id)) subscribers.set(id, new Set());
      subscribers.get(id).add(fn);
      return () => { if (subscribers.has(id)) subscribers.get(id).delete(fn); };
    },

    watch(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },

    pendingApply(run) {
      return readyToApply(run).length;
    },
  };
}
