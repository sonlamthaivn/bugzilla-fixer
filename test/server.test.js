import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createServer, start as startServer } from "../server/index.js";
import { setup } from "./helpers.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

async function start() {
  const ctx = setup();
  const { server } = createServer({ cfg: ctx.cfg, kit: ctx.kit, engines: ctx.engines });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (path, { method = "GET", body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method, headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const type = res.headers.get("content-type") || "";
    return { status: res.status, type, body: type.includes("json") ? await res.json() : await res.arrayBuffer() };
  };
  const until = async (path, test) => {
    let last;
    for (let i = 0; i < 300; i++) {
      last = (await call(path)).body;
      if (test(last)) return last;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error("timed out on " + path);
  };
  return { ...ctx, server, port, base, call, until };
}

test("API: projects, images, NeedInfo sends, freeing and deleting runs", async () => {
  const { server, call, until, calls } = await start();
  try {
    const up = await call("/api/uploads", { method: "POST", body: PNG, headers: { "Content-Type": "image/png" } });
    assert.equal(up.status, 201);
    const image = await call(up.body.url);
    assert.equal(image.type, "image/png");
    assert.equal((await call("/api/uploads", { method: "POST", body: "<script>", headers: { "Content-Type": "image/png" } })).status, 415);
    assert.equal((await call("/api/uploads/..%2Fconfig.json")).status, 404);

    const created = await call("/api/runs", { method: "POST", body: { link: "101", project: "Game", images: [up.body.name] } });
    assert.equal(created.status, 201);
    const id = created.body.id;
    let run = await until(`/api/runs/${id}`, r => r.status === "waiting");
    assert.equal(run.images.length, 1);
    assert.equal((await call(`/api/runs/${id}/images/${run.images[0]}`)).type, "image/png");
    assert.deepEqual(run.bugs.map(b => b.state), ["question", "question", "applied"]);

    const overview = (await call("/api/overview")).body;
    assert.equal(overview.projects.length, 1);
    const project = overview.projects[0];
    assert.equal(project.key, run.key);
    assert.equal(project.waiting, 2);
    assert.ok(project.size > 0);

    await call(`/api/runs/${id}/answers`, { method: "POST", body: { answers: { 101: { mode: "skip" }, 102: { mode: "skip" } } } });
    run = await until(`/api/runs/${id}`, r => r.status === "done");
    let page = (await call(`/api/projects/${run.key}`)).body;
    assert.equal(page.bugs.find(b => b.id === "102").state, "needinfo");
    assert.equal(page.runs.length, 1);

    // The NeedInfo put off still has its button: send it from the project page, with an image.
    const sent = await call(`/api/projects/${run.key}/bugs/102/needinfo`, { method: "POST", body: { comment: "Cần thêm thông tin: máy nào?", images: [up.body.name], runId: id } });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.after, "RESOLVED NeedInfo");
    assert.equal(calls.plans.at(-1).plan.bugs["102"].attachments.length, 1);
    page = (await call(`/api/projects/${run.key}`)).body;
    assert.equal(page.bugs.find(b => b.id === "102").state, "sent");
    assert.equal((await call(`/api/projects/${run.key}/bugs/102/release`, { method: "POST" })).status, 200);
    assert.equal((await call(`/api/projects/${run.key}/bugs/999/needinfo`, { method: "POST", body: { comment: "x" } })).status, 404);

    const compacted = await call(`/api/runs/${id}/compact`, { method: "POST" });
    assert.ok(compacted.body.freed > 0);
    assert.ok((await call(`/api/runs/${id}`)).body.compactedAt);
    assert.equal((await call(`/api/runs/${id}`, { method: "DELETE" })).status, 200);
    assert.equal((await call(`/api/runs/${id}`)).status, 404);
    assert.equal((await call("/api/cleanup", { method: "POST", body: { mode: "delete" } })).body.count, 0);
  } finally {
    server.close();
  }
});

test("API: other web pages and other host names are refused", async () => {
  const { server, call, port } = await start();
  try {
    const evil = await call("/api/runs", { method: "POST", body: { link: "101", project: "Game" }, headers: { Origin: "https://evil.example", "Content-Type": "text/plain" } });
    assert.equal(evil.status, 403);
    assert.equal((await call("/api/runs")).body.length, 0, "nothing was created");
    const own = await call("/api/cleanup", { method: "POST", body: {}, headers: { Origin: `http://127.0.0.1:${port}` } });
    assert.equal(own.status, 200);
    const rebound = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/overview", headers: { Host: `evil.example:${port}` } }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject);
    });
    assert.equal(rebound, 403);
    assert.equal((await call("/api/overview")).status, 200);
  } finally {
    server.close();
  }
});

test("API: a path no URL parser takes is refused, and the server goes on", async () => {
  const { server, port, call } = await start();
  try {
    const answer = await new Promise((resolve, reject) => {
      let text = "";
      const socket = net.connect(port, "127.0.0.1", () => socket.write("GET //[bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
      socket.on("data", d => { text += d; });
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    assert.match(answer, /^HTTP\/1\.1 400 /);
    assert.equal((await call("/api/config")).status, 200, "still serving");
  } finally {
    server.close();
  }
});

test("API: config, projects, create run, live events, answers, static UI", async () => {
  const { cfg, kit, engines } = setup();
  const { server } = createServer({ cfg, kit, engines });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = async (path, body) => {
    const res = await fetch(base + path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
    return { status: res.status, body: await res.json() };
  };
  try {
    const config = await json("/api/config");
    assert.equal(config.body.engine, "mock");
    assert.equal(config.body.testerVoice, true, "the new-run form's default for the tester voice");
    assert.equal(config.body.fullAccess, false, "the new-run form's default for Toàn quyền follows the config");
    assert.ok(!JSON.stringify(config.body).includes("password"));
    const projects = await json("/api/projects");
    assert.deepEqual(projects.body.map(p => p.name), ["Game"]);

    assert.equal((await json("/api/runs", { link: "" })).status, 400);
    const created = await json("/api/runs", { link: "101", project: "Game" });
    assert.equal(created.status, 201);
    const id = created.body.id;

    const events = await fetch(`${base}/api/runs/${id}/events`);
    const reader = events.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^event: state/);
    reader.cancel();

    let run;
    for (let i = 0; i < 200 && (!run || run.status !== "waiting"); i++) {
      run = (await json(`/api/runs/${id}`)).body;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(run.status, "waiting");
    assert.deepEqual([run.options.fullAccess, (run.approvals || []).length], [false, 0]);
    const late = await json(`/api/runs/${id}/approvals`, { id: "req-1", allow: true });
    assert.equal(late.status, 409, "no request waits once the turn is over");
    assert.match(late.body.error, /không còn chờ/);
    assert.equal((await json(`/api/runs/${id}/answers`, { answers: {} })).status, 400);
    assert.equal((await json(`/api/runs/${id}/answers`, { answers: { 101: { mode: "answer", text: "ok" }, 102: { mode: "skip" } } })).status, 200);
    for (let i = 0; i < 200 && run.status !== "done"; i++) {
      run = (await json(`/api/runs/${id}`)).body;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(run.status, "done");

    const page = await fetch(base + "/");
    assert.match(await page.text(), /Bugzilla Fixer/);
    assert.equal((await fetch(base + "/../package.json")).status, 404);
  } finally {
    server.close();
  }
});

test("API: signing in and out with a login and a password, always on the configured Bugzilla; secrets never come back", async () => {
  const { server, call, calls } = await start();
  try {
    const signedIn = (await call("/api/config")).body;
    assert.deepEqual(signedIn.account, { server: "http://bz", login: "me@example.com", name: "Trần Minh Dũng", apiKey: false, short: "Dũng" });
    assert.equal(signedIn.bugzillaServer, "http://bz");

    assert.deepEqual((await call("/api/account/logout", { method: "POST" })).body, { account: null });
    assert.deepEqual(calls.logout, ["http://bz"]);
    assert.equal((await call("/api/config")).body.account, null);
    assert.equal((await call("/api/account")).body.server, "http://bz");
    const refused = await call("/api/runs", { method: "POST", body: { link: "101", project: "Game" } });
    assert.equal(refused.status, 401);
    assert.match(refused.body.error, /chưa đăng nhập Bugzilla/);

    const ok = await call("/api/account/login", { method: "POST", body: { login: " me@example.com ", password: "pw", server: "http://elsewhere" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.account.login, "me@example.com");
    assert.ok(!JSON.stringify(ok.body).includes("pw"), "no secret in the answer");
    assert.deepEqual(calls.login.at(-1), { server: "http://bz", login: "me@example.com", apiKey: "" }, "the configured Bugzilla, whatever the form says");
  } finally {
    server.close();
  }
});

test("API: a refused login says why: missing fields, wrong login or password, tries left, locked, disabled", async () => {
  const { server, call, calls } = await start();
  const login = body => call("/api/account/login", { method: "POST", body });
  try {
    await call("/api/account/logout", { method: "POST" });
    for (const body of [{ login: "me@example.com" }, { password: "pw" }, { login: "  ", password: "pw" }]) {
      const missing = await login(body);
      assert.equal(missing.status, 400);
      assert.equal(missing.body.error, "Bạn nhập đủ tài khoản và mật khẩu nhé.");
    }
    assert.equal(calls.login.length, 0, "Bugzilla is not asked: no failed try counts towards its lockout");

    // Bugzilla answers a login it does not know like a wrong password, so as not to give accounts away.
    for (const body of [{ login: "me@example.com", password: "nope" }, { login: "nobody@example.com", password: "nope" }]) {
      const wrong = await login(body);
      assert.equal(wrong.status, 400);
      assert.equal(wrong.body.error, "Sai tài khoản hoặc mật khẩu Bugzilla.");
    }
    assert.equal((await login({ login: "me@example.com", password: "almost" })).body.error,
      "Sai tài khoản hoặc mật khẩu Bugzilla. Còn 2 lần thử: sai tiếp thì Bugzilla khoá đăng nhập tài khoản này 30 phút.");
    const locked = await login({ login: "locked@example.com", password: "pw" });
    assert.equal(locked.status, 400);
    assert.match(locked.body.error, /tạm khoá đăng nhập tài khoản này vì nhập sai mật khẩu nhiều lần, tới 2026-12-08 16:05:12 ICT\./);
    assert.match((await login({ login: "gone@example.com", password: "pw" })).body.error, /đã bị vô hiệu hoá \(Đã nghỉ việc\.\): bạn liên hệ người quản trị/);
    assert.equal((await call("/api/config")).body.account, null, "still signed out");
  } finally {
    server.close();
  }
});

test("API: signing in or out waits while Bugzilla is in use", async () => {
  const ctx = setup();
  const manager = { bugzillaBusy: () => true };
  const { server } = createServer({ cfg: ctx.cfg, kit: ctx.kit, engines: ctx.engines, manager });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post("/api/account/logout", {})).status, 409);
    assert.equal((await post("/api/account/login", { server: "http://bz", login: "me@example.com", password: "pw" })).status, 409);
    assert.ok(ctx.kit.account(), "still signed in");
    assert.equal(ctx.calls.login.length, 0);
  } finally {
    server.close();
  }
});

test("API: settings keep the game folders in the settings file; the folder dialog answers with a path", async () => {
  const ctx = setup();
  const titles = [];
  const picker = { pick: async title => { titles.push(title); return ctx.repo; } };
  const { server } = createServer({ cfg: ctx.cfg, kit: ctx.kit, engines: ctx.engines, picker });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, body) => {
    const res = await fetch(base + p, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    assert.deepEqual((await call("/api/pick-folder", { purpose: "project" })).body, { path: ctx.repo });
    assert.equal(titles[0], "Chọn thư mục repo game của dự án");
    assert.deepEqual((await call("/api/settings")).body.projects.map(p => p.name), ["Game"]);

    assert.match((await call("/api/settings", { projectRoots: ["games"] })).body.error, /đường dẫn đầy đủ/);
    assert.match((await call("/api/settings", { projectRoots: [path.join(ctx.tmp, "missing")] })).body.error, /Không thấy thư mục/);
    assert.equal(fs.existsSync(ctx.cfg.settingsFile), false, "nothing written for a refused list");

    const games = path.join(ctx.tmp, "games");
    for (const name of ["b-game", "a-game", "notes"]) fs.mkdirSync(path.join(games, name, name === "notes" ? "" : ".git"), { recursive: true });
    fs.writeFileSync(ctx.cfg.settingsFile, JSON.stringify({ port: 4999 }));
    const saved = await call("/api/settings", { projectRoots: [games, games + path.sep] });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.projectRoots, [games]);
    assert.deepEqual(saved.body.projects.map(p => p.name), ["a-game", "b-game"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(ctx.cfg.settingsFile, "utf8")), { port: 4999, projectRoots: [games] }, "other settings stay");
    assert.deepEqual((await call("/api/projects")).body.map(p => p.name), ["a-game", "b-game"]);

    const single = await call("/api/settings", { projectRoots: [ctx.repo] });
    assert.deepEqual(single.body.projects.map(p => p.name), ["Game"], "a picked repo is a project itself");
  } finally {
    server.close();
  }
});

test("start: --open shows the page once listening; a busy port says the assistant may run already", async () => {
  const ctx = setup();
  const quiet = () => {};
  const shown = [];
  const server = startServer({ cfg: { ...ctx.cfg, port: 0 }, open: true, kit: ctx.kit, engines: ctx.engines, browse: url => shown.push(url), log: quiet });
  await new Promise(r => server.once("listening", r));
  const port = server.address().port;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(shown, [`http://127.0.0.1:${port}`]);

  const said = [];
  const code = await new Promise(resolve => startServer({ cfg: { ...ctx.cfg, port }, open: true, kit: ctx.kit, engines: ctx.engines,
    browse: url => shown.push(url), log: text => said.push(text), exit: resolve }));
  assert.equal(code, 0);
  assert.match(said[0], /đang được dùng: có thể trợ lý đã chạy sẵn/);
  assert.deepEqual(shown, [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`]);
  server.close();
});
