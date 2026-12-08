// The real kit (Node -> bugzilla.py) against a fake Bugzilla on loopback: no real server is touched.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.js";
import { baseOf, createKit, explainKitError } from "../server/kit.js";

const ME = "dev@example.com";

// seen: the REST URLs it was sent.
function fakeBugzilla(seen = []) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname.startsWith("/rest/")) seen.push(req.url);
    if (url.pathname === "/rest/version") return json(200, { version: "5.0.6" });
    if (url.pathname === "/index.cgi" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "Bugzilla_login_request_cookie=r1; Path=/" });
      return res.end('<form><input type="hidden" name="Bugzilla_login_token" value="tok"></form>');
    }
    if (url.pathname === "/index.cgi") {
      let body = "";
      req.on("data", d => { body += d; });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const good = form.get("Bugzilla_login") === ME && form.get("Bugzilla_password") === "pä ss\"w" && form.get("Bugzilla_login_token") === "tok";
        res.writeHead(200, { "Content-Type": "text/html", ...(good ? { "Set-Cookie": ["Bugzilla_login=7; Path=/", "Bugzilla_logincookie=c1; Path=/"] } : {}) });
        // Bugzilla 5.0's error pages: a locked account, and the warning before a lockout.
        if (form.get("Bugzilla_login").startsWith("locked@")) {
          return res.end('<title>Account Locked</title><div id="error_msg" class="throw_error">Your IP (127.0.0.1) has been locked out of this account until 2026-12-08 16:05:12 ICT, as you have exceeded the maximum number of login attempts.</div>');
        }
        if (form.get("Bugzilla_password") === "almost") {
          return res.end('<title>Invalid Login Or Password</title><div id="error_msg" class="throw_error">The login or password you entered is not valid. If you do not enter the correct password after 1 more attempt(s), you will be locked out of this account for 30 minutes.</div>');
        }
        res.end("<html></html>");
      });
      return undefined;
    }
    if (url.pathname === "/rest/user") return json(200, { users: [{ id: 7, name: ME, real_name: "Lê Thu Hà" }] });
    if (url.pathname === "/rest/logout") return json(200, {});
    return json(404, { error: true, message: "no route" });
  });
}

test("kit: signs in through the script's stdin; the UI's account wins over BUGZILLA_* variables", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bugzilla-fixer-kit-"));
  const seen = [];
  const bugzilla = fakeBugzilla(seen);
  await new Promise(r => bugzilla.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${bugzilla.address().port}`;
  const saved = { ...process.env };
  Object.assign(process.env, { BUGZILLA_LOGIN: "someone@else", BUGZILLA_PASSWORD: "theirs", BUGZILLA_URL: "http://elsewhere" });
  try {
    const kitFile = path.join(tmp, "kit", "config.json");
    const kit = createKit(loadConfig({ kitConfig: kitFile, dataDir: path.join(tmp, "data"), bugzillaUrl: `${base}/` }));
    assert.equal(kit.server(), base, "the Bugzilla of the config");
    assert.equal(kit.account(), null);
    await assert.rejects(kit.login({ login: ME, password: "wrong" }), error => error.reason === "password" && error.remaining === null);
    await assert.rejects(kit.login({ login: ME, password: "almost" }), error => error.reason === "password" && error.remaining === 1 && error.minutes === 30);
    await assert.rejects(kit.login({ login: "locked@example.com", password: "x" }), error => error.reason === "locked" && error.until === "2026-12-08 16:05:12 ICT");
    await assert.rejects(kit.login({ server: base + "/nothing-here", login: ME, password: "x" }), error => error.reason === "server");

    const account = await kit.login({ login: ME, password: "pä ss\"w" });
    assert.deepEqual(account, { server: base, login: ME, name: "Lê Thu Hà", apiKey: false });
    assert.deepEqual(kit.account(), account);
    assert.equal(kit.account(base.toUpperCase()).login, ME, "server addresses compare without case");
    assert.equal(kit.account("http://other.example"), null);
    const file = path.join(tmp, "kit", "config.json");
    const entry = JSON.parse(fs.readFileSync(file, "utf8")).servers[base];
    assert.equal(entry.password, "pä ss\"w");
    assert.equal(entry.token, "7-c1", "the sign-in's web session becomes the REST token");
    assert.ok(seen.length && seen.every(u => !/Bugzilla_password|p%C3%A4/.test(u)), "the password is in no URL");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    await kit.logout();
    assert.equal(kit.account(), null);
    assert.ok(seen.some(u => u.startsWith("/rest/logout?") && u.includes("Bugzilla_token=7-c1")), "logout ends that session on Bugzilla");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).servers[base].token, undefined);
    assert.equal(kit.defaultServer(), base, "the address stays in the kit config");
    assert.equal(createKit(loadConfig({ kitConfig: kitFile, bugzillaUrl: "" })).server(), base, "without bugzillaUrl: the kit config's server");
  } finally {
    for (const name of ["BUGZILLA_LOGIN", "BUGZILLA_PASSWORD", "BUGZILLA_URL"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    bugzilla.close();
  }
});

test("kit: Bugzilla addresses of links, and the script's account errors in the UI's words", () => {
  assert.equal(baseOf("http://bz.example:8888/show_bug.cgi?id=1"), "http://bz.example:8888");
  assert.equal(baseOf("https://bz.example/bugzilla/buglist.cgi?x=1"), "https://bz.example/bugzilla");
  assert.equal(baseOf("https://bz.example/"), "https://bz.example");
  assert.equal(baseOf("17645"), null);
  assert.equal(baseOf("bz.example/show_bug.cgi?id=1"), null);
  assert.match(explainKitError("error: No credentials for http://bz. Run: bugzilla.py config set-server"), /chưa đăng nhập Bugzilla/);
  assert.match(explainKitError("error: GET /rest/bug: HTTP 401 The username or password you entered is not valid."), /đăng xuất rồi đăng nhập lại/);
  assert.equal(explainKitError(" error: Bugs not found \n"), "error: Bugs not found");
});
