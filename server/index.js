// HTTP server: JSON API + Server-Sent Events for live runs + the static UI in public/.
// Binds to 127.0.0.1 only: it can edit local repos and post to Bugzilla as the configured user, so it
// also refuses writes from other web pages (Origin) and requests under other host names (DNS rebinding).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { ROOT, expandHome, loadConfig, saveSettings } from "./config.js";
import { createKit } from "./kit.js";
import { createEngines, engineAvailable, engineType } from "./engines.js";
import { createRunManager, HttpError } from "./runs.js";
import { listProjects } from "./projects.js";
import { createModelCatalog } from "./models.js";
import { givenName } from "./voice.js";
import { pythonCommand } from "./command.js";
import { createPicker } from "./picker.js";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8" };
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const UPLOAD_LIMIT = 15e6;
const BUSY = "Mình đang tải bug hoặc cập nhật Bugzilla bằng tài khoản này: bạn đợi xong rồi đổi tài khoản nhé.";
// The script's reasons for refusing a login, in the UI's words. Bugzilla does not say whether the login
// or the password was wrong (so as not to give accounts away), so neither can we.
const LOGIN_ERRORS = {
  input: () => "Tài khoản hoặc mật khẩu chưa đúng dạng.",
  server: (error, server) => `Không kết nối được tới Bugzilla ở ${server}: ${error.message}`,
  password: error => "Sai tài khoản hoặc mật khẩu Bugzilla." + (error.remaining == null ? ""
    : ` Còn ${error.remaining} lần thử: sai tiếp thì Bugzilla khoá đăng nhập tài khoản này ${error.minutes || 30} phút.`),
  locked: error => `Bugzilla đang tạm khoá đăng nhập tài khoản này vì nhập sai mật khẩu nhiều lần${error.until ? `, tới ${error.until}` : ""}. Bạn đợi rồi thử lại, hoặc đặt lại mật khẩu trên trang Bugzilla nhé.`,
  disabled: error => `Tài khoản Bugzilla này đã bị vô hiệu hoá${error.detail ? ` (${error.detail})` : ""}: bạn liên hệ người quản trị Bugzilla nhé.`,
  api_key: error => `API key không dùng được (${error.message}).`,
};
const NO_SERVER = 'Chưa có địa chỉ Bugzilla: bạn đặt "bugzillaUrl" trong config.json rồi khởi động lại trợ lý nhé.';

const PICK_TITLES = { roots: "Chọn thư mục chứa các repo game", project: "Chọn thư mục repo game của dự án" };

// Folders typed or picked for projectRoots: absolute, existing folders, each once.
function checkRoots(list) {
  if (!Array.isArray(list) || list.length > 50) throw new HttpError(400, "Danh sách thư mục không hợp lệ.");
  const roots = [];
  for (const item of list) {
    const typed = expandHome(String(item || "").trim());
    if (!path.isAbsolute(typed)) throw new HttpError(400, `Cần đường dẫn đầy đủ (bắt đầu bằng / hoặc ổ đĩa như D:\\): ${item}`);
    const dir = path.resolve(typed);
    let stat = null;
    try { stat = fs.statSync(dir); } catch { /* missing */ }
    if (!stat || !stat.isDirectory()) throw new HttpError(400, `Không thấy thư mục: ${dir}`);
    if (!roots.includes(dir)) roots.push(dir);
  }
  return roots;
}

// The account for the UI: no secrets, plus the given name it greets the user with ("" = "bạn").
const accountView = account => account && { ...account, short: givenName(account.name) };

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, "Dữ liệu quá lớn.")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readBody(req) {
  const buf = await readRaw(req, 1e6);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString("utf8")); } catch { throw new HttpError(400, "JSON không hợp lệ"); }
}

// A file that goes away or cannot be read half way ends that response, never the server.
function pipeFile(res, file) {
  fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

function sendFile(res, file, type) {
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" });
  pipeFile(res, file);
}

function serveStatic(res, urlPath) {
  const publicDir = path.join(ROOT, "public");
  const file = path.normalize(path.join(publicDir, urlPath === "/" ? "index.html" : urlPath));
  if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end("Not found"); return;
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
  pipeFile(res, file);
}

// Served on loopback: only loopback host names (a rebinding page would carry its own name).
function hostAllowed(req, cfg) {
  if (!LOOPBACK.has(String(cfg.host))) return true;
  return LOOPBACK.has(String(req.headers.host || "").replace(/:\d+$/, "").toLowerCase());
}

// Browsers send Origin with every POST/DELETE; scripts and tests send none.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function openStream(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  const closers = [() => clearInterval(ping)];
  req.on("close", () => closers.forEach(fn => fn()));
  return {
    write: (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`),
    onClose: fn => closers.push(fn),
  };
}

export function createServer({ cfg = loadConfig(), kit, engines, manager, models, picker } = {}) {
  kit = kit || createKit(cfg);
  engines = engines || createEngines(cfg);
  manager = manager || createRunManager({ cfg, kit, engines });
  models = models || createModelCatalog(cfg);
  picker = picker || createPicker();
  const settingsView = async () => ({ projectRoots: cfg.projectRoots, settingsFile: cfg.settingsFile, projects: listProjects(cfg, await kit.productMap()) });

  const server = http.createServer(async (req, res) => {
    let url = null;
    const route = (method, pattern) => (req.method === method ? pattern.exec(url.pathname) : null);
    let m;
    try {
      // A path no URL parser takes ("//[x" from any page or script) is that request's error only.
      try { url = new URL(req.url, "http://localhost"); } catch { throw new HttpError(400, "Địa chỉ không hợp lệ."); }
      if (!hostAllowed(req, cfg)) throw new HttpError(403, "Host không hợp lệ.");
      if (!url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);
      if (req.method !== "GET" && !sameOrigin(req)) throw new HttpError(403, "Chặn yêu cầu đến từ trang web khác.");

      if (route("GET", /^\/api\/config$/)) {
        return send(res, 200, {
          skillDir: cfg.skillDir, skillFound: fs.existsSync(kit.script), projectRoots: cfg.projectRoots,
          engine: cfg.engine, engines: Object.keys(cfg.engines), autoApply: cfg.autoApply, testerVoice: cfg.testerVoice !== false, fullAccess: cfg.fullAccess === true, cleanup: cfg.cleanup,
          engineInfo: Object.fromEntries(Object.entries(cfg.engines).map(([name, e]) => [name, { available: engineAvailable(e), type: engineType(name, e), model: e.model || "", effort: e.effort || "" }])),
          model: (cfg.engines[cfg.engine] || {}).model || "", effort: (cfg.engines[cfg.engine] || {}).effort || "",
          account: accountView(kit.account()), bugzillaServer: kit.server(), platform: process.platform,
        });
      }
      if (route("GET", /^\/api\/account$/)) return send(res, 200, { account: accountView(kit.account()), server: kit.server() });
      if (route("POST", /^\/api\/account\/login$/)) {
        // Always the Bugzilla of the config (bugzillaUrl): the login page asks only for a login and a password.
        const body = await readBody(req);
        const login = String(body.login || "").trim();
        const password = String(body.password || "");
        if (!login || !password) throw new HttpError(400, "Bạn nhập đủ tài khoản và mật khẩu nhé.");
        const server = kit.server();
        if (!server) throw new HttpError(400, NO_SERVER);
        if (manager.bugzillaBusy()) throw new HttpError(409, BUSY);
        let account;
        try {
          account = await kit.login({ server, login, password, apiKey: String(body.apiKey || "").trim() });
        } catch (error) {
          if (error.code === "ENOENT") throw new HttpError(500, `Không chạy được Python (${pythonCommand(cfg.python).label}): bạn cài Python 3 rồi thử lại nhé.`);
          const explain = LOGIN_ERRORS[error.reason] || LOGIN_ERRORS.server;
          throw new HttpError(error.reason === "server" || !error.reason ? 502 : 400, explain(error, server));
        }
        return send(res, 200, { account: accountView(account) });
      }
      if (route("POST", /^\/api\/account\/logout$/)) {
        if (manager.bugzillaBusy()) throw new HttpError(409, BUSY);
        await kit.logout(kit.server());
        return send(res, 200, { account: null });
      }
      if (route("GET", /^\/api\/projects$/)) return send(res, 200, listProjects(cfg, await kit.productMap()));
      if (route("GET", /^\/api\/settings$/)) return send(res, 200, await settingsView());
      if (route("POST", /^\/api\/settings$/)) {
        const body = await readBody(req);
        if (body.projectRoots !== undefined) {
          const roots = checkRoots(body.projectRoots);
          saveSettings(cfg, { projectRoots: roots });
          cfg.projectRoots = roots;
        }
        return send(res, 200, await settingsView());
      }
      if (route("POST", /^\/api\/pick-folder$/)) {
        const { purpose } = await readBody(req);
        return send(res, 200, { path: await picker.pick(PICK_TITLES[purpose] || PICK_TITLES.roots) });
      }
      if (route("GET", /^\/api\/models$/)) {
        const engine = url.searchParams.get("engine") || cfg.engine;
        if (!cfg.engines[engine]) throw new HttpError(400, `Engine "${engine}" chưa được cấu hình.`);
        return send(res, 200, await models.list(engine, { refresh: url.searchParams.get("refresh") === "1" }));
      }
      if (route("GET", /^\/api\/overview$/)) return send(res, 200, manager.overview());
      if ((m = route("GET", /^\/api\/projects\/([0-9a-f]{12})$/))) return send(res, 200, await manager.project(m[1]));
      if ((m = route("POST", /^\/api\/projects\/([0-9a-f]{12})\/bugs\/(\d+)\/needinfo$/))) return send(res, 200, await manager.sendNeedinfo(m[1], m[2], await readBody(req)));
      if ((m = route("POST", /^\/api\/projects\/([0-9a-f]{12})\/bugs\/(\d+)\/release$/))) return send(res, 200, manager.release(m[1], m[2]));
      if ((m = route("POST", /^\/api\/projects\/([0-9a-f]{12})\/cleanup$/))) return send(res, 200, manager.cleanup({ ...(await readBody(req)), key: m[1] }));
      if (route("POST", /^\/api\/cleanup$/)) return send(res, 200, manager.cleanup({ ...(await readBody(req)), key: null }));

      if (route("POST", /^\/api\/uploads$/)) return send(res, 201, manager.uploads.save(await readRaw(req, UPLOAD_LIMIT)));
      if ((m = route("GET", /^\/api\/uploads\/([\w.-]+)$/))) {
        const file = manager.uploads.open(m[1]);
        if (!file) throw new HttpError(404, "Không có ảnh này.");
        return sendFile(res, file.path, file.type);
      }

      if (route("GET", /^\/api\/events$/)) {
        // "Something changed": the sidebar and project pages reload what they show.
        const stream = openStream(req, res);
        let timer = null;
        const off = manager.watch(() => {
          clearTimeout(timer);
          timer = setTimeout(() => stream.write("change", {}), 150);
        });
        stream.onClose(() => { clearTimeout(timer); off(); });
        stream.write("hello", {});
        return;
      }

      if (route("GET", /^\/api\/runs$/)) return send(res, 200, manager.list());
      if (route("POST", /^\/api\/runs$/)) return send(res, 201, manager.view(await manager.create(await readBody(req))));
      if ((m = route("GET", /^\/api\/runs\/([\w-]+)$/))) return send(res, 200, manager.view(manager.get(m[1])));
      if ((m = route("DELETE", /^\/api\/runs\/([\w-]+)$/))) return send(res, 200, manager.remove(m[1]));
      if ((m = route("GET", /^\/api\/runs\/([\w-]+)\/events$/))) {
        const run = manager.get(m[1]);
        const stream = openStream(req, res);
        stream.write("state", manager.view(run));
        const off = manager.subscribe(run.id, (type, data) => stream.write(type, type === "state" ? manager.view(data) : data));
        stream.onClose(off);
        return;
      }
      if ((m = route("GET", /^\/api\/runs\/([\w-]+)\/images\/([\w.-]+)$/))) {
        const file = manager.runImage(m[1], m[2]);
        if (!file) throw new HttpError(404, "Không có ảnh này.");
        return sendFile(res, file.path, file.type);
      }
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/answers$/))) return send(res, 200, manager.view(await manager.answer(m[1], (await readBody(req)).answers)));
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/apply$/))) return send(res, 200, manager.view(await manager.apply(m[1], await readBody(req))));
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/bugs\/(\d+)\/apply$/))) return send(res, 200, await manager.applyBug(m[1], m[2], await readBody(req)));
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/cancel$/))) return send(res, 200, manager.view(manager.cancel(m[1])));
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/approvals$/))) {
        const body = await readBody(req);
        return send(res, 200, manager.view(manager.decide(m[1], body.id, body.allow)));
      }
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/continue$/))) {
        const body = await readBody(req);
        const result = await manager.continueRun(m[1], body);
        return send(res, 200, body.dryRun ? result : manager.view(result));
      }
      if ((m = route("POST", /^\/api\/runs\/([\w-]+)\/compact$/))) return send(res, 200, manager.compact(m[1]));
      throw new HttpError(404, "Không có API này.");
    } catch (error) {
      if (!res.headersSent) send(res, error.status || 500, { error: error.message });
      else res.end();
    }
  });
  return { server, cfg, manager };
}

// The user's default browser on the page (--open, used by the launchers).
function openBrowser(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd.exe", ["/d", "/c", "start", "", url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

// Listens, and with open shows the page in the browser. A busy port most likely means the assistant
// already runs (started at login, or in another window): say so, show that page, and stop.
export function start({ cfg = loadConfig(), open = false, browse = openBrowser, log = console.log, exit = code => process.exit(code), ...deps } = {}) {
  const { server } = createServer({ cfg, ...deps });
  const host = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
  server.on("error", error => {
    if (error.code !== "EADDRINUSE") throw error;
    const url = `http://${host}:${cfg.port}`;
    log(`Cổng ${cfg.port} đang được dùng: có thể trợ lý đã chạy sẵn ở ${url}. Đổi "port" trong config.json nếu đó là ứng dụng khác.`);
    if (open) browse(url);
    exit(open ? 0 : 1);
  });
  server.listen(cfg.port, cfg.host, () => {
    const url = `http://${host}:${server.address().port}`;
    log(`Bugzilla Fixer: ${url}  (Ctrl+C để dừng)`);
    if (!fs.existsSync(path.join(cfg.skillDir, "scripts", "bugzilla.py"))) {
      log(`Không thấy skill tại ${cfg.skillDir} (đặt "skillDir" trong config.json).`);
    }
    if (open) browse(url);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start({ open: process.argv.includes("--open") });
}
