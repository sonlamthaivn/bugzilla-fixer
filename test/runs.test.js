import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRunManager, firstPrompt, answersPrompt, continuePrompt } from "../server/runs.js";
import { filterDigest } from "../server/kit.js";
import { projectKey } from "../server/store.js";
import { dress } from "../server/voice.js";
import { loadConfig } from "../server/config.js";
import { setup, waitFor } from "./helpers.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const settled = (manager, id) => () => !["fetching", "fixing", "applying"].includes(manager.get(id).status);
const prompts = run => fs.readFileSync(path.join(run.workDir, "mock-prompts.txt"), "utf8");
const planOf = run => JSON.parse(fs.readFileSync(path.join(run.workDir, "plan.json"), "utf8"));
const stateOf = (manager, runId, bugId) => manager.view(manager.get(runId)).bugs.find(b => b.id === bugId).state;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("prompts point the agent at the work dir and forbid applying", () => {
  const first = firstPrompt({ skillDir: "/skill", workDir: "/w", request: "chỉ bug UI" });
  assert.match(first, /bugzilla-bugfix/);
  assert.match(first, /Work dir: \/w/);
  assert.match(first, /chỉ bug UI/);
  assert.match(first, /Do not run `bugzilla\.py apply`, add "attachments" or commit/);
  assert.match(first, /Other agents may be fixing other bugs in this repo at the same time: .*never git checkout, restore, stash or reset/);
  assert.doesNotMatch(first, /Images|new information/);
  const next = answersPrompt({ workDir: "/w", answers: [{ id: "101", summary: "A", text: " Giữ avatar " }] });
  assert.match(next, /ANSWERS/);
  assert.match(next, /- Bug 101 \(A\): Giữ avatar$/m);
  const rich = firstPrompt({ skillDir: "/s", workDir: "/w", request: "", images: ["/w/images/a.png"], news: ["102"] });
  assert.match(rich, /Images from the user, look at them: \/w\/images\/a\.png/);
  assert.match(rich, /new information since .*: 102\./);
  const pictures = answersPrompt({ workDir: "/w", answers: [{ id: "1", summary: "S", text: "", images: ["/w/images/b.jpg"] }] });
  assert.match(pictures, /- Bug 1 \(S\): see the images \[images, look at them: \/w\/images\/b\.jpg\]/);
  // A new engine taking over gets the pictures too: the first request's and the answers'.
  const handover = continuePrompt({ mode: "new", skillDir: "/s", workDir: "/w", request: "chỉ bug UI", requestImages: ["/w/images/a.png"],
    previous: "claude", reason: "x", answers: [{ id: "101", text: "(see the images)", images: ["/w/images/c.png"] }] });
  assert.match(handover, /- Bug 101: \(see the images\) \[images, look at them: \/w\/images\/c\.png\]/);
  assert.match(handover, /chỉ bug UI\.\n- Images from the user with that request, look at them: \/w\/images\/a\.png/);
});

test("digest filter drops the sections of held bugs and keeps the rest", () => {
  const text = "# 3 bugs from http://bz (you: me).\n\n## 101 [CONFIRMED] A\n- qa: x\n\n## 102 [REOPENED] B\n- qa: y\n  more\n\n## 103 [NEW] C\n- qa: z\n\nSkipped: closed: 9\n";
  const out = filterDigest(text, ["102"]);
  assert.match(out, /^# 2 bugs/);
  assert.doesNotMatch(out, /## 102|qa: y|more/);
  assert.match(out, /## 101 \[CONFIRMED\] A\n- qa: x\n\n## 103 \[NEW\] C/);
  assert.match(out, /Skipped: closed: 9/);
  assert.match(out, /On hold, not in plan\.json .*: 102\n$/);
  const last = filterDigest(text, ["103"]);
  assert.doesNotMatch(last, /## 103/);
  assert.match(last, /Skipped: closed: 9/, "the footer is not part of the last section");
  assert.equal(filterDigest(text, ["999"]), text);
  const both = filterDigest(text, ["101", "103"], ["Held: 101", "Elsewhere: 103"]);
  assert.match(both, /^# 1 bugs/);
  assert.doesNotMatch(both, /## 101|## 103/);
  assert.match(both, /Skipped: closed: 9\n\nHeld: 101\nElsewhere: 103\n$/, "one pass, every note kept");
});

test("full loop: fetch, agent round, auto-apply, questions, answers, second round", async () => {
  const { cfg, kit, engines, calls, repo } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  const run = await manager.create({ link: "http://bz/show_bug.cgi?id=101", project: "Game", request: "" });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");

  const state = manager.get(run.id);
  assert.equal(state.project.path, repo);
  assert.deepEqual(calls.map, [["Game", repo]], "product remembered for next time");
  assert.deepEqual(calls.apply, [["103"]], "only the clear decision is applied");
  assert.deepEqual(state.bugs.map(b => b.action), ["ask", "needinfo", "fixed"]);
  assert.ok(state.sessionId.startsWith("mock-"));
  assert.ok(fs.existsSync(path.join(cfg.dataDir, "runs", run.id, "events.jsonl")));

  await manager.answer(run.id, {
    101: { mode: "answer", text: "Giữ avatar" },
    102: { mode: "tester", comment: "Cần thêm thông tin: video tái hiện?" },
  });
  await waitFor(() => manager.get(run.id).status === "done", "done");
  const done = manager.get(run.id);
  assert.deepEqual(calls.apply, [["103"], ["102"], ["101"]]);
  assert.notEqual(calls.plans[1].workDir, done.workDir, "a NeedInfo goes out through its own plan file");
  assert.equal(done.round, 2);
  assert.deepEqual(done.bugs.map(b => b.action), ["fixed", "needinfo", "fixed"]);
  assert.equal(done.bugs[1].comment, "Cần thêm thông tin: video tái hiện?");
  assert.equal(planOf(done).bugs["102"].comment, "Cần thêm thông tin: video tái hiện?", "the edit is kept for the next merge");
  assert.equal(done.bugs[1].applied.after, "RESOLVED NeedInfo");
  assert.equal(done.bugs[0].userAnswer, "Giữ avatar");
  assert.equal(stateOf(manager, run.id, "102"), "sent");
});

test("tester voice: the agent's comments are dressed before they go out; each run can switch it off", async () => {
  const { cfg, kit, engines, calls } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  const run = await manager.create({ link: "http://bz/show_bug.cgi?id=101", project: "Game", request: "" });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  const state = manager.get(run.id);
  const fixed = dress("fixed", "Đã sửa (mock).", "103", "Linh"); // reporter of 103: real name "LinhNT"
  assert.notEqual(fixed, "Đã sửa (mock).");
  assert.equal(state.bugs[2].comment, fixed, "the UI shows the comment testers will read");
  assert.equal(calls.plans[0].plan.bugs["103"].comment, fixed, "the script posts the dressed comment");
  assert.equal(state.bugs[2].applied.comment, fixed);
  assert.equal(state.bugs[1].comment, dress("needinfo", "Cần thêm thông tin: bạn gửi giúp video tái hiện (mock).", "102", "Hoa"));
  assert.match(state.bugs[2].comment.split("\n")[0], /\bLinh\b/, "the reporter is called by name");
  assert.match(prompts(state), /If you address the tester, call them "bạn" and yourself "mình"/);
  assert.equal(state.options.testerVoice, true, "on by default");

  // Switched off in the form for one run: the agent's text goes out as it is.
  const plain = setup();
  const other = createRunManager({ cfg: plain.cfg, kit: plain.kit, engines: plain.engines });
  const run2 = await other.create({ link: "http://bz/show_bug.cgi?id=101", project: "Game", request: "", testerVoice: false });
  await waitFor(() => other.get(run2.id).status === "waiting", "waiting");
  assert.equal(other.get(run2.id).options.testerVoice, false);
  assert.equal(plain.calls.plans[0].plan.bugs["103"].comment, "Đã sửa (mock).");
  assert.doesNotMatch(prompts(other.get(run2.id)), /If you address the tester/);
  assert.equal(other.overview().projects[0].recent[0].testerVoice, false, "the run list shows it");

  // testerVoice false in the config only changes the form's default.
  const off = setup();
  off.cfg.testerVoice = false;
  const third = createRunManager({ cfg: off.cfg, kit: off.kit, engines: off.engines });
  const run3 = await third.create({ link: "http://bz/show_bug.cgi?id=101", project: "Game", request: "" });
  assert.equal(run3.options.testerVoice, false);
  await waitFor(() => third.get(run3.id).status === "waiting", "waiting");
  const on = setup();
  on.cfg.testerVoice = false;
  on.cfg.testerNames = { qa103: "Thu" }; // by the part of the login before "@"
  const fourth = createRunManager({ cfg: on.cfg, kit: on.kit, engines: on.engines });
  const run4 = await fourth.create({ link: "http://bz/show_bug.cgi?id=101", project: "Game", request: "", testerVoice: true });
  await waitFor(() => fourth.get(run4.id).status === "waiting", "waiting");
  assert.equal(on.calls.plans[0].plan.bugs["103"].comment, dress("fixed", "Đã sửa (mock).", "103", "Thu"), "config.testerNames wins");
});

test("manual mode: the run stops, the user applies one bug or all of them, with edited comments and images", async () => {
  const { cfg, kit, engines, calls, world } = setup();
  world["104"] = { status: "CONFIRMED", resolution: "", others: 1 };
  const manager = createRunManager({ cfg, kit, engines });
  const run = await manager.create({ link: "101", project: "Game", autoApply: false });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  assert.deepEqual(calls.apply, []);
  assert.equal(manager.pendingApply(manager.get(run.id)), 2);
  await manager.answer(run.id, { 101: { mode: "skip" }, 102: { mode: "skip" } });
  await waitFor(() => manager.get(run.id).status === "review", "review");
  assert.deepEqual(calls.apply, [], "nothing goes to Bugzilla by itself");
  assert.equal(stateOf(manager, run.id, "103"), "pending");

  const image = manager.uploads.save(PNG).name;
  const one = await manager.applyBug(run.id, "103", { comment: "Đã sửa: nút to hơn (đã chỉnh).", images: [image] });
  assert.equal(one.after, "RESOLVED FIXED");
  const sent = calls.plans.at(-1).plan.bugs["103"];
  assert.equal(sent.comment, "Đã sửa: nút to hơn (đã chỉnh).");
  assert.ok(sent.attachments[0].startsWith(path.join(run.workDir, "images")), "the image is copied into the run");
  assert.equal(manager.get(run.id).status, "review", "104 still waits");
  await assert.rejects(manager.applyBug(run.id, "101", {}), /chưa có quyết định/);

  await manager.apply(run.id, { edits: { 104: { comment: "Đã sửa: 104 (sửa lại)." } } });
  await waitFor(() => manager.get(run.id).status === "done", "done");
  assert.deepEqual(calls.apply.at(-1), ["104"]);
  assert.equal(manager.get(run.id).bugs.find(b => b.id === "104").applied.comment, "Đã sửa: 104 (sửa lại).");
  assert.equal(manager.pendingApply(manager.get(run.id)), 0);
  assert.equal(stateOf(manager, run.id, "102"), "needinfo", "a NeedInfo put off can still be sent");
  manager.release(projectKey(manager.get(run.id).project.path), "102");
  assert.equal(stateOf(manager, run.id, "102"), "released", "…or released, even after being put off");
});

test("only the images the user gave a bug leave the machine: what the agent lists in plan.json is dropped and logged", async () => {
  const { cfg, kit, engines, calls, flags, tmp, world } = setup();
  const secret = path.join(tmp, "secret.txt");
  fs.writeFileSync(secret, "password=hunter2");
  flags.attach = secret;
  world["104"] = { status: "CONFIRMED", resolution: "", others: 1 };
  const manager = createRunManager({ cfg, kit, engines });

  // Auto mode: 103 and 104 go out at once, without the agent's file.
  const auto = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(auto.id).status === "waiting", "waiting");
  assert.deepEqual(calls.apply, [["103", "104"]]);
  for (const id of ["103", "104"]) assert.equal(calls.plans[0].plan.bugs[id].attachments, undefined, id);
  assert.equal(planOf(manager.get(auto.id)).bugs["103"].attachments, undefined, "plan.json no longer lists it");
  assert.ok(manager.get(auto.id).log.some(e => e.kind === "tool-error" && e.text.includes(secret)), "the log says what was dropped");

  // Manual mode (a project of its own, so no hold shifts the decisions): the user's image goes, even
  // over a file planted under its name in the work dir.
  const other = setup();
  other.flags.attach = secret;
  other.world["104"] = { status: "CONFIRMED", resolution: "", others: 1 };
  const second = createRunManager({ cfg: other.cfg, kit: other.kit, engines: other.engines });
  const manual = await second.create({ link: "101", project: "Game", autoApply: false });
  await waitFor(() => second.get(manual.id).status === "waiting", "waiting");
  const image = second.uploads.save(PNG).name;
  const planted = path.join(manual.workDir, "images", image);
  fs.mkdirSync(path.dirname(planted), { recursive: true });
  fs.writeFileSync(planted, Buffer.concat([PNG, fs.readFileSync(secret)]));
  await second.applyBug(manual.id, "103", { comment: "Đã sửa: nút to hơn.", images: [image] });
  assert.deepEqual(other.calls.plans.at(-1).plan.bugs["103"].attachments, [planted]);
  assert.deepEqual(fs.readFileSync(planted), PNG, "the planted file was replaced by the user's image");
  // Apply all: 104 has no edit, so it goes without the agent's file.
  await second.apply(manual.id, {});
  await waitFor(() => other.calls.apply.length === 2, "104 applied");
  assert.deepEqual(other.calls.apply.at(-1), ["104"]);
  assert.equal(other.calls.plans.at(-1).plan.bugs["104"].attachments, undefined);
});

test("an answer or an edit refused for one bug changes no other bug", async () => {
  const { cfg, kit, engines, calls, world } = setup();
  world["104"] = { status: "CONFIRMED", resolution: "", others: 1 };
  const manager = createRunManager({ cfg, kit, engines });
  const run = await manager.create({ link: "101", project: "Game", autoApply: false });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  await assert.rejects(manager.answer(run.id, { 101: { mode: "answer", text: "Giữ avatar" }, 102: { mode: "tester", comment: " " } }),
    error => error.status === 400 && /102 cần nội dung hỏi tester/.test(error.message));
  assert.equal(manager.get(run.id).bugs.find(b => b.id === "101").handled, null, "101's answer is not lost");
  assert.equal(stateOf(manager, run.id, "101"), "question");
  const before = planOf(manager.get(run.id)).bugs["103"].comment;
  await assert.rejects(manager.apply(run.id, { edits: { 103: { comment: "Đã sửa: A." }, 104: { comment: " " } } }), /104 cần comment/);
  assert.equal(planOf(manager.get(run.id)).bugs["103"].comment, before, "103's edit waits with the others");
  assert.deepEqual(calls.apply, []);
  await manager.answer(run.id, { 101: { mode: "answer", text: "Giữ avatar" }, 102: { mode: "skip" } });
  await waitFor(() => manager.get(run.id).status === "review", "review");
  assert.equal(manager.get(run.id).bugs.find(b => b.id === "101").action, "fixed");
});

test("two NeedInfo sends at once each go out with their own comment and images", async () => {
  const { cfg, kit, engines, calls } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  const key = projectKey(manager.get(run.id).project.path);
  const image = manager.uploads.save(PNG).name;
  await Promise.all([
    manager.sendNeedinfo(key, "102", { comment: "Cần thêm thông tin: máy nào?", images: [image] }),
    manager.sendNeedinfo(key, "102", { comment: "Cần thêm thông tin: bản nào?" }),
  ]);
  const sends = calls.plans.slice(-2).map(p => p.plan.bugs["102"]);
  assert.deepEqual(sends.map(e => e.comment), ["Cần thêm thông tin: máy nào?", "Cần thêm thông tin: bản nào?"]);
  assert.deepEqual(sends.map(e => (e.attachments || []).length), [1, 0]);
});

test("a project path typed with a trailing slash is the same project; a file is no project", async () => {
  const { cfg, kit, engines, repo, tmp } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  const a = await manager.create({ link: "101", project: repo + path.sep });
  assert.equal(a.project.path, repo);
  await waitFor(settled(manager, a.id), "first run");
  const b = await manager.create({ link: "101", project: path.join(repo, "..", path.basename(repo)) });
  await waitFor(settled(manager, b.id), "second run");
  assert.equal(manager.overview().projects.length, 1);
  assert.equal((await manager.project(manager.overview().projects[0].key)).runs.length, 2);
  fs.writeFileSync(path.join(tmp, "notes.txt"), "x");
  await assert.rejects(manager.create({ link: "101", project: path.join(tmp, "notes.txt") }), /Không tìm thấy dự án/);
});

test("cancelling while the bugs are fetched stops the script; Bugzilla counts as in use until it has exited", async () => {
  const { cfg, kit, engines } = setup();
  let child = null;
  const slow = { ...kit, fetch: (link, workDir, { onSpawn } = {}) => new Promise((resolve, reject) => {
    child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    onSpawn(child);
    child.on("exit", (code, signal) => reject(new Error(`fetch exited with ${code ?? signal}`)));
  }) };
  const manager = createRunManager({ cfg, kit: slow, engines });
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => child, "fetch started");
  manager.cancel(run.id);
  assert.equal(manager.get(run.id).status, "cancelled");
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "script stopped", 4000);
  await waitFor(() => !manager.bugzillaBusy(), "account free");
  assert.equal(manager.get(run.id).status, "cancelled", "the failed fetch changes the cancelled run no more");
});

test("a NeedInfo bug stays with the user in later runs of the project until new information arrives", async () => {
  const { cfg, kit, engines, calls, world } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  // Run 1: 101 ask, 102 needinfo, 103 fixed; both questions put off.
  const first = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(first.id).status === "waiting", "waiting");
  await manager.answer(first.id, { 101: { mode: "skip" }, 102: { mode: "skip" } });
  await waitFor(() => manager.get(first.id).status === "done", "done");
  assert.equal(stateOf(manager, first.id, "102"), "needinfo");

  // Run 2, nothing new on 102: it never reaches the agent.
  const second = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, second.id), "second run");
  const run2 = manager.get(second.id);
  assert.ok(!("102" in planOf(run2).bugs));
  assert.doesNotMatch(fs.readFileSync(path.join(run2.workDir, "digest.md"), "utf8"), /## 102 /);
  assert.doesNotMatch(prompts(run2), /\b102\b/);
  const held = run2.bugs.find(b => b.id === "102");
  assert.equal(held.action, "needinfo");
  assert.equal(held.held.runId, first.id);
  assert.equal(stateOf(manager, second.id, "102"), "needinfo");
  assert.ok(run2.log.some(e => /Giữ lại 1 bug NeedInfo/.test(e.text)));

  // Send it from run 2 with a picture: one update, through the project's own plan file.
  const image = manager.uploads.save(PNG).name;
  await manager.applyBug(second.id, "102", { comment: "Cần thêm thông tin: máy nào?", images: [image] });
  const send = calls.plans.at(-1);
  assert.notEqual(send.workDir, run2.workDir);
  assert.deepEqual(Object.keys(send.plan.bugs), ["102"]);
  assert.equal(send.plan.bugs["102"].attachments.length, 1);
  assert.equal(stateOf(manager, first.id, "102"), "sent", "every run of the project shows it sent");
  assert.equal(stateOf(manager, second.id, "102"), "sent");

  // Run 3: Bugzilla shows our NeedInfo and nothing else: still held.
  const third = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, third.id), "third run");
  assert.ok(manager.get(third.id).bugs.find(b => b.id === "102").held);

  // The tester answers: run 4 gives 102 back to the agent and says why.
  world["102"].others += 1;
  const fourth = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, fourth.id), "fourth run");
  const run4 = manager.get(fourth.id);
  assert.ok(!run4.bugs.find(b => b.id === "102").held);
  assert.ok("102" in planOf(run4).bugs);
  assert.match(prompts(run4), /new information since .*\b102\b/);
});

test("releasing a hold gives the bug back to the agent in the next run", async () => {
  const { cfg, kit, engines } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  const first = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(first.id).status === "waiting", "waiting");
  const key = projectKey(manager.get(first.id).project.path);
  assert.equal((await manager.project(key)).bugs.find(b => b.id === "102").state, "question");
  manager.release(key, "102");
  assert.equal(stateOf(manager, first.id, "102"), "released");
  assert.equal(manager.get(first.id).status, "waiting", "101 still asks");
  await manager.answer(first.id, { 101: { mode: "skip" } });
  await waitFor(() => manager.get(first.id).status === "done", "done");
  assert.equal(stateOf(manager, first.id, "102"), "released", "settling again does not hold it again");
  const second = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, second.id), "second run");
  assert.ok("102" in planOf(manager.get(second.id)).bugs);
});

test("runs of one project work side by side on different bugs; a bug another run's agent has stays with it", async () => {
  const { cfg, kit, engines, flags, world } = setup();
  world["104"] = { status: "CONFIRMED", resolution: "", others: 1 };
  world["105"] = { status: "CONFIRMED", resolution: "", others: 1 };
  const gate = gatedEngines(engines);
  const manager = createRunManager({ cfg, kit, engines: gate.engines });
  const start = ids => { flags.ids = ids; return manager.create({ link: ids.join(" "), project: "Game" }); };

  // A waits for the user on 101 (ask) and 102 (needinfo); E stopped on a usage limit.
  const a = await start(["101", "102", "103"]);
  await waitFor(() => manager.get(a.id).status === "waiting", "A waiting");
  flags.limitOnce = true;
  const e = await start(["104"]);
  await waitFor(() => manager.get(e.id).status === "error", "E stopped");

  // B's agent is held at work on 101 and 104: neither A nor E is working, so B takes both.
  const releaseB = gate.hold();
  const b = await start(["101", "104"]);
  await waitFor(() => manager.get(b.id).status === "fixing", "B fixing");
  assert.deepEqual(manager.get(b.id).working, ["101", "104"]);

  // C, started meanwhile: 104 stays with B, C fixes 105 alongside it.
  const c = await start(["104", "105"]);
  await waitFor(settled(manager, c.id), "C settled");
  const runC = manager.get(c.id);
  assert.deepEqual(runC.bugs.map(x => x.id), ["105"]);
  assert.deepEqual(runC.skipped.filter(s => s.runId).map(s => [s.id, s.runId]), [["104", b.id]]);
  assert.deepEqual(Object.keys(planOf(runC).bugs), ["105"]);
  const digest = fs.readFileSync(path.join(runC.workDir, "digest.md"), "utf8");
  assert.doesNotMatch(digest, /## 104 /);
  assert.match(digest, /another agent in this repo right now, not in plan\.json: 104\n$/);
  assert.ok(runC.log.some(x => x.text.includes(`bug 104 đang được lượt ${b.id} xử lý`)));
  assert.equal(manager.get(b.id).status, "fixing", "B is still at work");

  // D has only B's bugs: nothing for its agent, no tokens spent.
  const d = await start(["101"]);
  await waitFor(settled(manager, d.id), "D settled");
  const runD = manager.get(d.id);
  assert.deepEqual([runD.status, runD.round, runD.bugs.length], ["done", 0, 0]);
  assert.match(runD.summary, /đang có lượt khác sửa/);

  // Answers and continue turns wait only when another run's agent has their bugs.
  const refused = await manager.answer(a.id, { 101: { mode: "answer", text: "Giữ avatar" } }).catch(x => x);
  assert.equal(refused.status, 409);
  assert.ok(refused.message.includes(`bug 101 đang được lượt ${b.id} xử lý`), refused.message);
  assert.equal(manager.get(a.id).bugs.find(x => x.id === "101").handled, null, "nothing taken from the answer");
  assert.equal((await manager.continueRun(e.id, { engine: "mock" }).catch(x => x)).status, 409);
  assert.equal((await manager.continueRun(e.id, { engine: "mock", dryRun: true })).mode, "resume", "the prompt preview still works");
  await manager.answer(a.id, { 102: { mode: "answer", text: "Màn Shop" } });
  assert.deepEqual(manager.get(a.id).working, ["102"]);
  await waitFor(() => settled(manager, a.id)() && manager.get(a.id).bugs.find(x => x.id === "102").action === "fixed", "A answered");
  assert.equal(manager.get(b.id).status, "fixing", "A's answer round ran while B was still at work");

  releaseB();
  await waitFor(settled(manager, b.id), "B settled");
  assert.equal(manager.get(b.id).working, null);
  await manager.continueRun(e.id, { engine: "mock" });
  await waitFor(settled(manager, e.id), "E continued");
  assert.deepEqual(manager.get(e.id).turns.map(t => t.outcome), ["limit", "ok"]);
});

test("pasted images reach the agent: copied into the run's work dir and named in the prompt", async () => {
  const { cfg, kit, engines } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  await assert.rejects(manager.create({ link: "101", project: "Game", images: ["0123456789abcdef.png"] }), /không còn trên máy/);
  assert.throws(() => manager.uploads.save(Buffer.from("<html>")), /Chỉ nhận ảnh/);
  const a = manager.uploads.save(PNG).name;
  const run = await manager.create({ link: "101", project: "Game", request: "theo ảnh", images: [a] });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  const copy = path.join(run.workDir, "images", a);
  assert.ok(fs.existsSync(copy));
  assert.match(prompts(run), new RegExp(`look at them: ${escapeRe(copy)}`));
  const b = manager.uploads.save(Buffer.concat([PNG, Buffer.from("b")])).name;
  await manager.answer(run.id, { 101: { mode: "answer", text: "", images: [b] }, 102: { mode: "skip" } });
  await waitFor(() => manager.get(run.id).status === "done", "done");
  assert.match(prompts(run), new RegExp(`- Bug 101 \\(Bug 101\\): see the images \\[images, look at them: ${escapeRe(path.join(run.workDir, "images", b))}\\]`));
  assert.deepEqual(manager.get(run.id).bugs[0].userImages, [b]);
  assert.equal(manager.runImage(run.id, b).type, "image/png");
  assert.equal(manager.runImage(run.id, "../run.json"), null);
});

test("freeing and deleting runs: media and logs go, decisions and NeedInfo holds stay", async () => {
  const { cfg, kit, engines } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  await manager.answer(run.id, { 101: { mode: "skip" }, 102: { mode: "skip" } });
  await waitFor(() => manager.get(run.id).status === "done", "done");
  const dir = path.join(cfg.dataDir, "runs", run.id);
  const key = projectKey(manager.get(run.id).project.path);
  assert.ok(fs.existsSync(path.join(dir, "work", "101", "att", "1-video.mp4")));
  const agyLog = path.join(dir, "work", "agy-1795680000000.log"); // agy's CLI log for a turn
  fs.writeFileSync(agyLog, "x".repeat(1000));
  const storage = manager.overview().storage;
  assert.equal(storage.freeable.runs, 1);
  assert.ok(storage.freeable.size >= 4096);

  assert.equal(manager.cleanup({ mode: "compact", olderThanDays: 1 }).count, 0, "too recent");
  assert.equal(manager.cleanup({ mode: "compact", key: "000000000000" }).count, 0, "another project");
  const freed = manager.cleanup({ mode: "compact", key });
  assert.equal(freed.count, 1);
  assert.ok(freed.freed >= 4096);
  assert.ok(!fs.existsSync(path.join(dir, "work", "101")));
  assert.ok(!fs.existsSync(agyLog));
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")));
  assert.ok(fs.existsSync(path.join(dir, "work", "plan.json")));
  const compacted = manager.get(run.id);
  assert.ok(compacted.compactedAt);
  assert.ok(compacted.log.every(e => e.kind === "step" || e.kind === "result"));
  assert.equal(compacted.bugs.find(b => b.id === "103").applied.after, "RESOLVED FIXED");
  assert.equal(manager.overview().storage.freeable.runs, 0);

  assert.equal(manager.cleanup({ mode: "delete" }).count, 1);
  assert.ok(!fs.existsSync(dir));
  assert.throws(() => manager.get(run.id), /Không tìm thấy lượt chạy/);
  const project = await manager.project(key);
  assert.deepEqual(project.bugs.map(b => [b.id, b.state, b.runId]), [["102", "needinfo", null]], "the hold outlives its run");
  const restarted = createRunManager({ cfg, kit, engines });
  assert.equal(restarted.list().length, 0);
  assert.equal((await restarted.project(key)).bugs[0].id, "102");
  assert.throws(() => manager.cleanup({ mode: "nope" }), /mode/);
});

// Holds agent turns at work: after hold(), the next turn waits until the function it returns is called.
function gatedEngines(engines) {
  const gates = [];
  return {
    hold() { let open; gates.push(new Promise(resolve => { open = resolve; })); return open; },
    engines: { ...engines, run: async (name, opts) => { const gate = gates.shift(); if (gate) await gate; return engines.run(name, opts); } },
  };
}

// After hold(), the next agent turn works until its process is killed, then takes a moment to exit
// (exitedAt), as a real CLI does; other turns run the mock.
function killableEngines(engines) {
  const out = { exitedAt: 0, hold() { held = true; } };
  let held = false;
  out.engines = { ...engines, run: (name, opts) => {
    if (!held) return engines.run(name, opts);
    held = false;
    return new Promise(resolve => {
      opts.onEvent({ kind: "session", sessionId: "held-1" });
      opts.onSpawn({ kill: () => setTimeout(() => { out.exitedAt = Date.now(); resolve({ code: null, signal: "SIGTERM", sessionId: "held-1", result: null }); }, 100) });
    });
  } };
  return out;
}

// Records which engine, session and model each agent turn used.
function spyEngines(engines) {
  const seen = [];
  return { seen, engines: { ...engines, run: (name, opts) => { seen.push({ name, resume: opts.resume || null, model: (opts.overrides || {}).model || "" }); return engines.run(name, opts); } } };
}

test("out of tokens: the run says so, then goes on with another engine and model, keeping the context", async () => {
  const { cfg, kit, engines, flags, calls } = setup();
  const spy = spyEngines(engines);
  const manager = createRunManager({ cfg, kit, engines: spy.engines });
  flags.limitOnce = true;
  const run = await manager.create({ link: "101", project: "Game", request: "chỉ bug UI" });
  await waitFor(() => manager.get(run.id).status === "error", "stopped");
  let state = manager.get(run.id);
  assert.equal(state.stopped.reason, "limit");
  assert.match(state.error, /^Agent hết lượt dùng \/ token \(mock\): Claude AI usage limit reached \(mở lại lúc \d\d:\d\d/);
  assert.deepEqual(state.turns.map(t => [t.engine, t.kind, t.outcome]), [["mock", "first", "limit"]]);
  assert.deepEqual(calls.apply, [], "nothing from a stopped turn reaches Bugzilla");
  const view = manager.view(state);
  assert.deepEqual([view.resume.reason, view.resume.decided, view.resume.total], ["limit", 1, 3]);

  const same = await manager.continueRun(run.id, { engine: "mock", dryRun: true });
  assert.equal(same.mode, "resume");
  assert.match(same.prompt, /Your previous turn stopped before it finished \(out of tokens \/ usage limit\)/);
  const other = await manager.continueRun(run.id, { engine: "mock2", text: "Ưu tiên bug 102", dryRun: true });
  assert.equal(other.mode, "new");
  assert.match(other.prompt, /You take over a run that another agent \(mock\) could not finish \(out of tokens/);
  assert.match(other.prompt, /Decided in plan\.json: 101\. Still to decide: 102, 103\./);
  assert.match(other.prompt, /check git status and git diff first/);
  assert.match(other.prompt, /Other agents may be fixing other bugs in this repo/);
  assert.match(other.prompt, /Extra request from the user: chỉ bug UI\./);
  assert.match(other.prompt, /Last notes of the previous agent: Đã sửa bug 101/);
  assert.match(other.prompt, /Task: Ưu tiên bug 102/);
  assert.equal(manager.get(run.id).status, "error", "a dry run changes nothing");

  await manager.continueRun(run.id, { engine: "mock2", model: "m2", text: "Ưu tiên bug 102" });
  await waitFor(() => manager.get(run.id).status === "waiting", "continued");
  state = manager.get(run.id);
  assert.deepEqual([state.options.engine, state.options.model, state.stopped, state.error], ["mock2", "m2", null, ""]);
  assert.deepEqual(state.turns.map(t => [t.engine, t.kind, t.outcome]), [["mock", "first", "limit"], ["mock2", "continue", "ok"]]);
  assert.ok(state.sessions.mock && state.sessions.mock2 && state.sessions.mock !== state.sessions.mock2);
  assert.deepEqual(spy.seen.map(s => [s.name, s.resume, s.model]), [["mock", null, ""], ["mock2", null, "m2"]]);
  assert.match(prompts(state), /You take over a run/);

  // Later turns go on in the new engine's session.
  const mock2Session = state.sessions.mock2;
  await manager.answer(run.id, { 101: { mode: "answer", text: "Giữ" }, 102: { mode: "skip" } });
  await waitFor(() => manager.get(run.id).status === "done", "done");
  assert.deepEqual(spy.seen.at(-1), { name: "mock2", resume: mock2Session, model: "m2" });
  assert.equal((await manager.continueRun(run.id, { engine: "mock", dryRun: true }).catch(e => e)).status, 409, "a finished run has nothing to continue");
});

test("a command refused in headless mode stops the run, names the command and can be continued", async () => {
  const { cfg, kit, engines, calls } = setup();
  cfg.engines.mock.autoSkip = 0; // stop at once, as before auto-skipping
  const refused = 'cd /repo && echo "---" && find src -type f | sort';
  // What the antigravity parser hands over when agy refuses a command and ends the turn.
  const denying = { ...engines, run: async (name, opts) => {
    opts.onEvent({ kind: "session", sessionId: "agy-1" });
    opts.onEvent({ kind: "tool-error", text: `run_command: permission check failed for unsandboxed "${refused}"` });
    return { code: 0, sessionId: "agy-1", result: { kind: "result", isError: true, subtype: "denied", text: "", denied: refused, sessionId: "agy-1" } };
  } };
  const manager = createRunManager({ cfg, kit, engines: denying });
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "error", "stopped");
  const state = manager.get(run.id);
  assert.equal(state.stopped.reason, "denied");
  assert.match(state.error, /bị chặn giữa chừng/);
  assert.ok(state.error.includes(refused), state.error);
  assert.match(state.error, /engines\.mock\.allow[^]*hoặc chọn Toàn quyền/);
  assert.deepEqual(state.turns.map(t => t.outcome), ["denied"]);
  assert.ok(!state.log.some(e => /hoàn tất/.test(e.text)), "never reported as done");
  assert.deepEqual(calls.apply, []);
  assert.equal(manager.view(state).resume.reason, "denied");
  const next = await manager.continueRun(run.id, { engine: "mock", dryRun: true });
  assert.equal(next.mode, "resume");
  assert.match(next.prompt, /stopped before it finished \(a command was refused/);
});

test("a turn ended on a refused command goes on by itself in the same session, without that command", async () => {
  const { cfg, kit, engines, flags, calls } = setup();
  const spy = spyEngines(engines);
  const manager = createRunManager({ cfg, kit, engines: spy.engines });
  flags.deny = "2 npm run build";
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, run.id), "settled");
  const state = manager.get(run.id);
  assert.equal(state.status, "waiting");
  assert.equal(state.error, "");
  assert.ok(!state.stopped);
  assert.deepEqual(state.turns.map(t => [t.kind, t.outcome]), [["first", "denied"], ["skip", "denied"], ["skip", "ok"]]);
  assert.deepEqual(spy.seen.map(s => s.resume), [null, state.turns[0].sessionId, state.turns[1].sessionId], "each skip turn resumes the session");
  assert.ok(state.log.some(e => /bị chặn lệnh: npm run build\. Mình cho agent làm tiếp, bỏ qua lệnh đó \(lần 1\/3\)/.test(e.text)));
  assert.ok(state.log.some(e => /\(lần 2\/3\)/.test(e.text)));
  assert.match(prompts(state), /Your last command was refused, which ended your turn: npm run build\.[^]*Do not run it again/);
  assert.deepEqual(calls.apply, [["103"]], "the decisions of the turn that finished go out as usual");

  // Past the cap the run stops for the user, saying how many it skipped.
  cfg.engines.mock.autoSkip = 1;
  flags.deny = "3 npm test";
  const capped = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(capped.id).status === "error", "stopped");
  const stopped = manager.get(capped.id);
  assert.equal(stopped.stopped.reason, "denied");
  assert.match(stopped.error, /npm test[^]*\(Mình đã tự bỏ qua 1 lệnh bị chặn trước đó\.\)$/);
  assert.deepEqual(stopped.turns.map(t => [t.kind, t.outcome]), [["first", "denied"], ["skip", "denied"]]);
});

test("Claude's permission requests wait on the run page: Cho phép runs the call, Bỏ qua refuses it", async () => {
  const { cfg, kit, engines, flags } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  flags.ask = "npm run build";
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => (manager.get(run.id).approvals || []).length === 1, "a request");
  let state = manager.get(run.id);
  assert.equal(state.status, "fixing", "the agent waits, the run is still at work");
  const [request] = state.approvals;
  assert.deepEqual([request.tool, request.text, request.reason], ["Bash", "npm run build", "mock: needs approval"]);
  assert.ok(state.log.some(e => /Agent xin phép Bash: npm run build · chờ bạn duyệt\./.test(e.text)));
  assert.equal(manager.list().find(r => r.id === run.id).approvals, 1);
  assert.equal(manager.view(state).approvals.length, 1);
  assert.throws(() => manager.decide(run.id, "nope", true), e => e.status === 409);
  manager.decide(run.id, request.id, true);
  assert.deepEqual(manager.get(run.id).approvals, []);
  assert.throws(() => manager.decide(run.id, request.id, true), e => e.status === 409, "answered once");
  await waitFor(settled(manager, run.id), "settled");
  state = manager.get(run.id);
  assert.equal(state.status, "waiting");
  assert.equal(fs.readFileSync(path.join(state.workDir, "mock-approvals.txt"), "utf8"), "allow\n");
  assert.ok(state.log.some(e => /Bạn cho phép Bash: npm run build/.test(e.text)));
  assert.match(fs.readFileSync(path.join(state.workDir, "mock-args.txt"), "utf8"), /--input-format stream-json/);

  const other = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => (manager.get(other.id).approvals || []).length === 1, "another request");
  manager.decide(other.id, manager.get(other.id).approvals[0].id, false);
  await waitFor(settled(manager, other.id), "settled");
  assert.equal(fs.readFileSync(path.join(manager.get(other.id).workDir, "mock-approvals.txt"), "utf8"), "deny\n");
  assert.ok(manager.get(other.id).log.some(e => /Bạn bỏ qua Bash: npm run build/.test(e.text)));
  assert.equal(manager.get(other.id).status, "waiting", "a skipped call does not stop the run");
});

test("a cancelled run drops its requests; Claude set not to ask refuses them itself", async () => {
  const { cfg, kit, engines, flags } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  flags.ask = "npm run build";
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => (manager.get(run.id).approvals || []).length === 1, "a request");
  const id = manager.get(run.id).approvals[0].id;
  manager.cancel(run.id);
  assert.deepEqual(manager.get(run.id).approvals, []);
  assert.throws(() => manager.decide(run.id, id, true), e => e.status === 409);

  cfg.engines.mock.ask = false;
  const quiet = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, quiet.id), "settled");
  const state = manager.get(quiet.id);
  assert.equal(state.status, "waiting");
  assert.equal(fs.readFileSync(path.join(state.workDir, "mock-approvals.txt"), "utf8"), "refused\n");
  assert.doesNotMatch(fs.readFileSync(path.join(state.workDir, "mock-args.txt"), "utf8"), /--input-format/);
});

test("Toàn quyền: on by default; the agent asks nothing, the run and its turns say so, and Làm tiếp can turn it off", async () => {
  const { cfg, kit, engines, flags } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  flags.ask = "npm run build";
  const run = await manager.create({ link: "101", project: "Game", fullAccess: true });
  await waitFor(settled(manager, run.id), "settled");
  let state = manager.get(run.id);
  assert.equal(state.status, "waiting");
  assert.equal(state.options.fullAccess, true);
  assert.equal(state.turns[0].fullAccess, true);
  assert.equal(manager.list().find(r => r.id === run.id).fullAccess, true);
  assert.equal(fs.readFileSync(path.join(state.workDir, "mock-approvals.txt"), "utf8"), "full\n");
  const args = fs.readFileSync(path.join(state.workDir, "mock-args.txt"), "utf8");
  assert.match(args, /--dangerously-skip-permissions/);
  assert.doesNotMatch(args, /--input-format/);
  assert.ok(state.log.some(e => /Toàn quyền: agent không hỏi gì\./.test(e.text)));

  // Only true turns it on; Làm tiếp keeps it unless the form says otherwise.
  flags.ask = "";
  const plain = await manager.create({ link: "101", project: "Game", fullAccess: "yes" });
  assert.equal(manager.get(plain.id).options.fullAccess, false);
  await waitFor(settled(manager, plain.id), "settled");
  // A run that does not say follows config.fullAccess, on by default (the new-run form starts from it).
  assert.equal(loadConfig({ settingsFile: path.join(cfg.dataDir, "none.json") }).fullAccess, true);
  cfg.fullAccess = true;
  const byDefault = await manager.create({ link: "101", project: "Game" });
  assert.equal(manager.get(byDefault.id).options.fullAccess, true);
  await waitFor(settled(manager, byDefault.id), "settled");
  assert.match(fs.readFileSync(path.join(manager.get(byDefault.id).workDir, "mock-args.txt"), "utf8"), /--dangerously-skip-permissions/);
  cfg.fullAccess = false;
  flags.limitOnce = true;
  const stopped = await manager.create({ link: "101", project: "Game", fullAccess: true });
  await waitFor(() => manager.get(stopped.id).status === "error", "stopped");
  const kept = await manager.continueRun(stopped.id, { engine: "mock", dryRun: true });
  assert.equal(kept.mode, "resume");
  assert.equal(manager.get(stopped.id).options.fullAccess, true, "a dry run changes nothing");
  await manager.continueRun(stopped.id, { engine: "mock", fullAccess: false });
  await waitFor(settled(manager, stopped.id), "continued");
  state = manager.get(stopped.id);
  assert.equal(state.options.fullAccess, false);
  assert.deepEqual(state.turns.map(t => Boolean(t.fullAccess)), [true, false]);
});

test("an agy account without auto mode: the run says it ran in the default mode", async () => {
  const { cfg, kit, engines } = setup();
  cfg.engines.mock.mode = "auto"; // as configured for antigravity
  // What engines.run reports when agy's CLI log shows it settled on the default mode.
  const fallback = { ...engines, run: async (name, opts) => ({ ...(await engines.run(name, opts)), agentMode: "default" }) };
  const manager = createRunManager({ cfg, kit, engines: fallback });
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(settled(manager, run.id), "settled");
  const state = manager.get(run.id);
  assert.ok(state.log.some(e => /chưa được Google bật chế độ auto/.test(e.text)));
  assert.equal(state.turns[0].agentMode, "default");
  cfg.engines.mock.mode = "";
  const plain = createRunManager({ cfg, kit, engines: fallback });
  const other = await plain.create({ link: "101", project: "Game" });
  await waitFor(settled(plain, other.id), "settled");
  assert.ok(!plain.get(other.id).log.some(e => /chế độ auto/.test(e.text)), "only when auto was asked for");
});

test("a run cancelled while its agent works goes on with Làm tiếp, even before the killed agent has exited", async () => {
  const { cfg, kit, engines } = setup();
  const held = killableEngines(engines);
  const spy = spyEngines(held.engines);
  const manager = createRunManager({ cfg, kit, engines: spy.engines });
  held.hold();
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "fixing", "fixing");
  manager.cancel(run.id);
  assert.equal(manager.get(run.id).status, "cancelled");
  assert.equal(manager.view(manager.get(run.id)).resume.reason, "cancelled");

  // Làm tiếp at once: the turn starts when the killed agent has exited, in its session.
  await manager.continueRun(run.id, { engine: "mock", text: "Làm tiếp" });
  assert.equal(manager.get(run.id).status, "fixing", "shown at work right away");
  await assert.rejects(manager.continueRun(run.id, { engine: "mock" }), /đang chạy rồi/, "one continue at a time");
  await waitFor(settled(manager, run.id), "continued");
  const state = manager.get(run.id);
  assert.equal(state.status, "waiting");
  assert.equal(state.error, "");
  assert.deepEqual(state.turns.map(t => [t.kind, t.outcome]), [["first", "cancelled"], ["continue", "ok"]]);
  assert.ok(held.exitedAt && state.turns[1].at >= held.exitedAt, "the new agent starts after the old one exited");
  assert.deepEqual(spy.seen.at(-1), { name: "mock", resume: "held-1", model: "" });
  assert.match(prompts(state), /stopped before it finished \(cancelled by the user\)[^]*Task: Làm tiếp/);
});

test("Bugzilla updates are not cancelled half way", async () => {
  const { cfg, kit, engines, calls } = setup();
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  const slow = { ...kit, apply: async (dir, ids) => { await gate; return kit.apply(dir, ids); } };
  const manager = createRunManager({ cfg, kit: slow, engines });
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "applying", "applying");
  assert.throws(() => manager.cancel(run.id), e => e.status === 409 && /đang cập nhật Bugzilla/.test(e.message));
  open();
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  assert.deepEqual(calls.apply, [["103"]]);
});

test("continuing on the same engine resumes its session with the model picked", async () => {
  const { cfg, kit, engines, flags } = setup();
  const spy = spyEngines(engines);
  const manager = createRunManager({ cfg, kit, engines: spy.engines });
  flags.limitOnce = true;
  const run = await manager.create({ link: "101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "error", "stopped");
  const session = manager.get(run.id).sessionId;
  await assert.rejects(manager.continueRun(run.id, { engine: "nope" }), /chưa được cấu hình/);
  await manager.continueRun(run.id, { engine: "mock", model: "bigger", effort: "high", text: "Làm tiếp" });
  await waitFor(() => manager.get(run.id).status === "waiting", "continued");
  assert.deepEqual(spy.seen.at(-1), { name: "mock", resume: session, model: "bigger" });
  assert.match(prompts(manager.get(run.id)), /Your previous turn stopped[^]*Task: Làm tiếp/);
  assert.equal(manager.get(run.id).turns.at(-1).resumed, true);
});

test("a run needs the Bugzilla account signed in, on the server of its links", async () => {
  const { cfg, kit, engines } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  await assert.rejects(manager.create({ link: "101\nhttp://other.example/bugzilla/show_bug.cgi?id=5", project: "Game" }),
    /thuộc Bugzilla http:\/\/other\.example\/bugzilla, còn mình làm việc với Bugzilla http:\/\/bz/);
  const run = await manager.create({ link: "HTTP://BZ/show_bug.cgi?id=101", project: "Game" });
  await waitFor(() => manager.get(run.id).status === "waiting", "waiting");
  assert.equal(manager.bugzillaBusy(), false);
  await kit.logout();
  await assert.rejects(manager.create({ link: "101", project: "Game" }), error => error.status === 401 && /chưa đăng nhập Bugzilla/.test(error.message));
  assert.equal(manager.list().length, 1);
});

test("unknown project and missing link are refused before anything runs", async () => {
  const { cfg, kit, engines } = setup();
  const manager = createRunManager({ cfg, kit, engines });
  await assert.rejects(manager.create({ link: "" }), /chưa dán link Bugzilla/);
  await assert.rejects(manager.create({ link: "101", project: "Khong-co" }), /Không tìm thấy dự án/);
});

test("runs survive a restart; an interrupted active run is marked so; old finished runs are freed", async () => {
  const { cfg, kit, engines } = setup();
  const first = createRunManager({ cfg, kit, engines });
  const run = await first.create({ link: "101", project: "Game" });
  await waitFor(() => first.get(run.id).status === "waiting", "waiting");
  const file = path.join(cfg.dataDir, "runs", run.id, "run.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...saved, status: "fixing", turns: [...saved.turns, { ...saved.turns[0], outcome: "running" }] }));
  const second = createRunManager({ cfg, kit, engines });
  assert.equal(second.get(run.id).status, "interrupted");
  assert.equal(second.get(run.id).turns.at(-1).outcome, "interrupted", "no turn shows as still running");
  assert.equal(second.list()[0].id, run.id);

  fs.writeFileSync(file, JSON.stringify({ ...saved, status: "done", updatedAt: Date.now() - 8 * 86400000 }));
  const third = createRunManager({ cfg, kit, engines });
  assert.ok(third.get(run.id).compactedAt, "compactAfterDays (7 by default) frees it at startup");
  assert.ok(!fs.existsSync(path.join(cfg.dataDir, "runs", run.id, "work", "101")));
});
