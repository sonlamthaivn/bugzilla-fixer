// Bugzilla Fixer UI (vanilla JS, no build). Pages: overview (#/), project (#/project/<key>),
// run (#/run/<id>, live), new run (#/new). Images pasted or dropped into a text field are uploaded
// to /api/uploads and sent by name. Drafts (text and images) survive re-renders and reloads.
// The pixel art (robot scenes, confetti) lives in pixel.js, the whack-a-bug mini game in game.js.
import { robot, robotHead, bug, scene, phase, burstFrom, celebrate } from "./pixel.js";
import { mountGame, gamePlaying, openGame, setGameNote } from "./game.js";

const main = document.getElementById("main");
const nav = document.getElementById("nav");
const toastBox = document.getElementById("toasts");

// The UI speaks as a friendly assistant ("mình", "trợ lý") to the user ("bạn", or their given name in
// greetings). Bugzilla comments have their own voice (server/voice.js); agent prompts stay neutral.
let account = null; // the Bugzilla account signed in: { server, login, name, short }
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
// "Lan ơi, " with a known name, else nothing: cap(hey() + "…") starts a greeting either way.
const hey = () => (account && account.short ? `${account.short} ơi, ` : "");
const who = () => (account && account.short) || "bạn";
const STATUS = {
  fetching: "Đang tải bug", fixing: "Đang sửa", applying: "Đang cập nhật Bugzilla", waiting: "Chờ bạn trả lời",
  review: "Chờ bạn duyệt", done: "Xong", error: "Lỗi", cancelled: "Đã huỷ", interrupted: "Bị gián đoạn",
};
const ACTION = {
  fixed: "Đã sửa", needinfo: "Cần thông tin", ask: "Cần xác nhận", later: "Làm sau", wontfix: "Không phải lỗi",
  duplicate: "Trùng", comment: "Chỉ comment", skip: "Bỏ qua", "": "Chưa quyết định",
};
const APPLY_LABEL = {
  fixed: "Chuyển RESOLVED FIXED", later: "Chuyển RESOLVED LATER", wontfix: "Chuyển RESOLVED WONTFIX",
  duplicate: "Chuyển RESOLVED DUPLICATE", comment: "Gửi comment",
};
const ACTIVE = new Set(["fetching", "fixing", "applying"]);
const FINISHED = new Set(["done", "error", "cancelled", "interrupted"]);
const ENGINE_NAMES = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", mock: "mock (thử giao diện)" };
const FILTERS = [
  ["all", "Tất cả", () => true],
  ["todo", "Cần bạn", b => ["question", "pending", "needinfo"].includes(b.state)],
  ["fixed", "Đã sửa", b => b.action === "fixed"],
  ["needinfo", "Cần thông tin", b => b.action === "needinfo"],
  ["ask", "Cần xác nhận", b => b.action === "ask"],
  ["later", "Làm sau", b => b.action === "later"],
  ["wontfix", "Không phải lỗi", b => b.action === "wontfix"],
];

let config = null;
let localProjects = [];
let overview = null;
let view = { name: "home" };
let current = null; // the open run
let projectData = null; // the open project
let projectFilter = "all";
let source = null;
let pendingPrefill = null;

// ---- helpers ----------------------------------------------------------------------------------

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTime = t => t ? new Date(t).toLocaleString("vi-VN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }) : "";
const fmtTokens = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n || 0);
const fmtSize = n => !n ? "0 KB" : n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB";
// Claude reports USD; Codex and Antigravity report tokens only.
const usage = r => r.costUsd ? `$${r.costUsd.toFixed(3)}` : r.tokens ? `${fmtTokens(r.tokens)} token` : "$0.000";
const engineLabel = name => ENGINE_NAMES[name] || name;
const stateOf = b => `${b.status || ""} ${b.resolution || ""}`.trim();
const badge = (cls, text) => `<span class="badge ${esc(cls)}">${esc(text)}</span>`;
const statusBadge = status => badge(status, STATUS[status] || status);
const actionBadge = action => badge(action || "none", ACTION[action || ""] ?? action);
const bugLink = bug => bug.link ? `<a href="${esc(bug.link)}" target="_blank" rel="noopener">#${esc(bug.id)}</a>` : `#${esc(bug.id)}`;
const bugTitle = bug => `${bugLink(bug)} <span>${esc(bug.summary)}</span>`;
// A link's text decoded; a stray "%" (not an escape) stays as typed instead of throwing.
const safeDecode = text => { try { return decodeURIComponent(text); } catch { return text; } };
const shortLink = link => {
  const text = String(link || "");
  const id = text.match(/id=(\d+)/);
  if (id && !/buglist/.test(text)) return `Bug ${id[1]}`;
  const named = text.match(/namedcmd=([^&]+)/);
  if (named) return `List: ${safeDecode(named[1].replace(/\+/g, " "))}`;
  return text.length > 60 ? text.slice(0, 57) + "…" : text;
};

async function api(path, options = {}) {
  const res = await fetch("/api" + path, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json" },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
  return data;
}

function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  toastBox.appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, kind === "error" ? 8000 : 3500);
}

// party: pixels pop from the button when the action worked.
async function withBusy(button, fn, party = false) {
  const pop = party && button ? burstFrom(button) : null;
  if (button) { button.disabled = true; button.classList.add("busy"); }
  try {
    await fn();
    if (pop) pop();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (button && button.isConnected) { button.disabled = false; button.classList.remove("busy"); }
  }
}

// Every page render goes through paint(). Live updates re-render often: looping animations pick up
// at the same phase, and only the first render after a route change plays the enter animation.
let entering = false;
function paint(html, el = main) {
  el.style.setProperty("--phase", phase());
  if (el === main) { main.classList.toggle("enter", entering); entering = false; }
  el.innerHTML = html;
}
const loading = (text = "Đang mở…") => `<div class="loading"><div class="loadbar"><i></i></div>${esc(text)}</div>`;

// The robot on top of a page: a scene, a title, a line under it, and anything else (stats, buttons).
const hero = (mode, title, sub, extra = "") => `<section class="hero hero-${esc(mode)}">${scene(mode)}
  <div class="hero-text"><h2 class="hero-title">${esc(title)}</h2>${sub ? `<div class="hero-sub">${esc(sub)}</div>` : ""}${extra}</div></section>`;

// Drafts: field key -> text, "<key>:images" -> uploaded image names. One localStorage entry.
const drafts = (() => {
  const KEY = "bf-drafts";
  let data = {};
  try { data = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { /* private mode */ }
  const persist = () => { try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* full or private */ } };
  return {
    get: (key, fallback) => (key in data ? data[key] : fallback),
    set(key, value) { data[key] = value; persist(); },
    clear(prefix) {
      let gone = false;
      for (const key of Object.keys(data)) if (key === prefix || key.startsWith(prefix + ":")) { delete data[key]; gone = true; }
      if (gone) persist();
    },
  };
})();
const imagesOf = field => drafts.get(field + ":images", []);
// The text of a field: what is on screen, else the draft, else the default.
const fieldText = (field, fallback = "") => {
  const el = main.querySelector(`textarea[data-draft="${CSS.escape(field)}"]`);
  return String(el ? el.value : drafts.get(field, fallback) ?? "").trim();
};

// A page re-render must not wipe what the user is typing: wait until the field loses focus.
let deferred = null;
const editing = () => {
  const el = document.activeElement;
  return Boolean(el && main.contains(el) && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|search|number)$/.test(el.type))));
};
function guarded(render) {
  if (editing()) { deferred = render; return; }
  deferred = null;
  render();
}
main.addEventListener("focusout", () => setTimeout(() => {
  if (deferred && !editing()) { const render = deferred; deferred = null; render(); }
}, 350));

// <details data-keep="name"> stay open across re-renders.
const openDetails = new Set();
main.addEventListener("toggle", event => {
  const el = event.target;
  if (el.dataset && el.dataset.keep) el.open ? openDetails.add(el.dataset.keep) : openDetails.delete(el.dataset.keep);
}, true);
const keepOpen = name => `data-keep="${esc(name)}" ${openDetails.has(name) ? "open" : ""}`;

// ---- image fields -------------------------------------------------------------------------------

const MAX_SIDE = 1600;
const MAX_BYTES = 900 * 1024; // Bugzilla's default attachment limit is 1000 KB

function imgField(field, textarea) {
  return `<div class="imgfield" data-field="${esc(field)}">
    ${textarea}
    <div class="thumbs">${thumbs(field)}</div>
    <div class="imgbar">Dán ảnh (⌘V / Ctrl+V) hoặc kéo thả vào ô · <button type="button" class="linkish" data-pick>chọn ảnh…</button><input type="file" accept="image/*" multiple hidden data-file></div>
  </div>`;
}

function thumbs(field) {
  return imagesOf(field).map(name => `<span class="thumb">
    <a href="/api/uploads/${esc(name)}" target="_blank" rel="noopener"><img src="/api/uploads/${esc(name)}" alt="ảnh"></a>
    <button type="button" class="thumb-x" data-remove="${esc(name)}" title="Bỏ ảnh này">×</button></span>`).join("");
}

function renderThumbs(field) {
  const el = main.querySelector(`.imgfield[data-field="${CSS.escape(field)}"] .thumbs`);
  if (el) el.innerHTML = thumbs(field);
}

const toBlob = (canvas, type, quality) => new Promise(resolve => canvas.toBlob(resolve, type, quality));

// Screenshots are big: fit them in MAX_SIDE and under MAX_BYTES (also cheaper for the agent to look at).
async function shrinkImage(file) {
  if (file.type === "image/gif") return file;
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { return file; }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size <= MAX_BYTES && /^image\/(png|jpeg|webp)$/.test(file.type)) { bitmap.close(); return file; }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  if (file.type === "image/png") {
    const png = await toBlob(canvas, "image/png");
    if (png && png.size <= MAX_BYTES) return png;
  }
  return (await toBlob(canvas, "image/jpeg", 0.88)) || file;
}

async function addImages(field, files) {
  const box = () => main.querySelector(`.imgfield[data-field="${CSS.escape(field)}"]`);
  if (box()) box().classList.add("busy");
  for (const file of files) {
    if (!file.type.startsWith("image/")) { toast(`${file.name || "Tệp này"} không phải ảnh.`, "error"); continue; }
    try {
      const blob = await shrinkImage(file);
      const res = await fetch("/api/uploads", { method: "POST", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      const list = imagesOf(field);
      if (!list.includes(data.name)) drafts.set(field + ":images", [...list, data.name]);
    } catch (error) {
      toast(`Không thêm được ảnh: ${error.message}`, "error");
    }
  }
  if (box()) box().classList.remove("busy");
  renderThumbs(field);
}

main.addEventListener("paste", event => {
  const box = event.target.closest && event.target.closest(".imgfield");
  if (!box || !event.clipboardData) return;
  const files = [...event.clipboardData.items].filter(i => i.kind === "file" && i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean);
  if (!files.length) return;
  // Word or Excel put a picture of copied text on the clipboard too: text wins, unless the
  // "text" is just the name of a copied image file (Finder).
  const text = (event.clipboardData.getData("text/plain") || "").trim();
  if (text && !/^[^\n]+\.(png|jpe?g|gif|webp|heic|tiff?)$/i.test(text)) return;
  event.preventDefault();
  addImages(box.dataset.field, files);
});
main.addEventListener("dragover", event => {
  const box = event.target.closest && event.target.closest(".imgfield");
  if (!box || ![...(event.dataTransfer.items || [])].some(i => i.kind === "file")) return;
  event.preventDefault();
  box.classList.add("drop");
});
main.addEventListener("dragleave", event => {
  const box = event.target.closest && event.target.closest(".imgfield");
  if (box && !box.contains(event.relatedTarget)) box.classList.remove("drop");
});
main.addEventListener("drop", event => {
  const box = event.target.closest && event.target.closest(".imgfield");
  if (!box) return;
  event.preventDefault();
  box.classList.remove("drop");
  addImages(box.dataset.field, [...event.dataTransfer.files]);
});
// A file dropped next to a field must not make the browser leave the page.
window.addEventListener("dragover", event => event.preventDefault());
window.addEventListener("drop", event => event.preventDefault());

main.addEventListener("input", event => {
  const key = event.target.dataset && event.target.dataset.draft;
  if (key && event.target.tagName === "TEXTAREA") drafts.set(key, event.target.value);
});
main.addEventListener("change", event => {
  const t = event.target;
  if (t.matches("input[type=radio][data-draft]")) {
    drafts.set(t.dataset.draft, t.value);
    syncModes(t.closest(".question"));
  } else if (t.matches("input[type=file][data-file]")) {
    addImages(t.closest(".imgfield").dataset.field, [...t.files]);
    t.value = "";
  }
});

function syncModes(card) {
  if (!card) return;
  const mode = (card.querySelector("input[type=radio]:checked") || {}).value || "answer";
  card.querySelectorAll("[data-for]").forEach(el => { el.hidden = el.dataset.for !== mode; });
}

// ---- sidebar ------------------------------------------------------------------------------------

function projectCounts(p) {
  return [
    p.active ? `<span class="dot" title="Đang sửa bug"></span>` : "",
    p.waiting ? `<span class="badge waiting" title="${p.waiting} bug chờ bạn trả lời">${p.waiting} hỏi</span>` : "",
    p.pendingApply ? `<span class="badge review" title="${p.pendingApply} bug chờ chuyển trạng thái trên Bugzilla">${p.pendingApply} chuyển</span>` : "",
    p.holds ? `<span class="badge needinfo" title="${p.holds} bug NeedInfo chưa gửi cho tester">${p.holds} NI</span>` : "",
    p.approvals ? `<span class="badge waiting" title="Agent xin phép ${p.approvals} việc, chờ bạn Cho phép hoặc Bỏ qua">${p.approvals} xin phép</span>` : "",
  ].join("");
}

function runLink(r) {
  const active = view.name === "run" && view.id === r.id;
  return `<li><a class="run-link ${active ? "active" : ""}" href="#/run/${esc(r.id)}">
    <span class="when">${esc(fmtTime(r.createdAt))} · ${esc(shortLink(r.link))}</span>
    ${statusBadge(r.status)}${r.approvals ? badge("waiting", "xin phép") : ""}</a></li>`;
}

function renderSidebar() {
  const o = overview || { projects: [], orphans: [], storage: {} };
  paint(`
    <a class="nav-link ${view.name === "home" ? "active" : ""}" href="#/">Tổng quan</a>
    <a class="nav-link ${view.name === "settings" ? "active" : ""}" href="#/settings">Cài đặt</a>
    <h2>Dự án</h2>
    <ul class="projects">${o.projects.map(p => `
      <li>
        <a class="project-link ${view.name === "project" && view.key === p.key ? "active" : ""}" href="#/project/${esc(p.key)}">
          <span class="name">${esc(p.name)}</span><span class="counts">${projectCounts(p)}</span></a>
        ${view.key === p.key && p.recent.length ? `<ul class="runs">${p.recent.map(runLink).join("")}
          ${p.runs > p.recent.length ? `<li><a class="more" href="#/project/${esc(p.key)}">… ${p.runs - p.recent.length} lượt khác</a></li>` : ""}</ul>` : ""}
      </li>`).join("") || `<li class="muted pad">Chưa có dự án nào.</li>`}</ul>
    ${o.orphans.length ? `<h2>Chưa rõ dự án</h2><ul class="runs">${o.orphans.map(runLink).join("")}</ul>` : ""}
    <a class="storage-mini" href="#/">Dữ liệu: ${esc(fmtSize(o.storage.total))}</a>`, nav);
}

// ---- shared pieces ------------------------------------------------------------------------------

function autoCleanupText() {
  const c = (overview && overview.cleanup) || config.cleanup || {};
  const parts = [c.compactAfterDays > 0 ? `giải phóng lượt đã xong sau ${c.compactAfterDays} ngày` : "không tự giải phóng"];
  if (c.deleteAfterDays > 0) parts.push(`xoá lượt cũ hơn ${c.deleteAfterDays} ngày`);
  return `Tự động: ${parts.join(", ")} (đổi được trong config.json, mục "cleanup").`;
}

function storagePanel({ total, uploads, freeRuns, freeSize, key }) {
  return `<section class="panel">
    <h3>Bộ nhớ</h3>
    <p>Đang dùng <b>${esc(fmtSize(total))}</b>${uploads ? ` (ảnh bạn dán: ${esc(fmtSize(uploads))})` : ""}. Phần lớn là ảnh/video đính kèm tải từ Bugzilla và log chi tiết của agent.
      <b>Giải phóng</b> chỉ xoá những thứ đó: quyết định, comment, tóm tắt và các bug NeedInfo đang giữ vẫn còn.</p>
    <div class="actions">
      <button class="button ghost" data-do="cleanup" data-mode="compact" data-key="${esc(key || "")}" ${freeRuns ? "" : "disabled"}>Giải phóng ${freeRuns} lượt đã xong (${esc(fmtSize(freeSize))})</button>
      <button class="button ghost danger-text" data-do="cleanup" data-mode="delete" data-key="${esc(key || "")}">Xoá lượt cũ…</button>
    </div>
    <small class="muted">${esc(autoCleanupText())}</small>
  </section>`;
}

function needinfoEditor(bug, key, runId) {
  const field = `h:${key}:${bug.id}`;
  const comment = (bug.hold && bug.hold.comment) || bug.comment;
  const from = bug.held ? bug.held.runId : null;
  return `<div class="todo">
    <div class="todo-head">${bugTitle(bug)} ${actionBadge("needinfo")}
      ${from ? `<span class="muted small">giữ từ ${from === runId ? "lượt này" : `<a href="#/run/${esc(from)}">lượt trước</a>`}</span>` : ""}</div>
    ${bug.question ? `<details class="why" ${keepOpen("why-" + bug.id)}><summary>Mình cần biết gì</summary><div class="ask-text">${esc(bug.question)}</div></details>` : ""}
    ${imgField(field, `<textarea rows="4" data-draft="${esc(field)}" placeholder="Comment hỏi tester">${esc(drafts.get(field, comment))}</textarea>`)}
    <div class="actions">
      <button class="button" data-do="send-needinfo" data-key="${esc(key)}" data-bug="${esc(bug.id)}" data-run="${esc(runId || "")}">Gửi NeedInfo lên Bugzilla</button>
      <button class="button ghost" data-do="release" data-key="${esc(key)}" data-bug="${esc(bug.id)}">Để mình xử lý lại ở lượt sau</button>
    </div>
  </div>`;
}

function needinfoPanel(bugs, key, runId) {
  if (!bugs.length || !key) return "";
  return `<section class="panel attention">
    <h3>NeedInfo chưa gửi (${bugs.length})</h3>
    <p class="muted">Mình sẽ không động vào các bug này ở những lượt sau của dự án, cho tới khi tester trả lời trên Bugzilla hoặc bạn cho xử lý lại.
      Bạn gửi câu hỏi cho tester lúc nào cũng được: sửa comment, dán ảnh nếu cần.</p>
    ${bugs.map(b => needinfoEditor(b, key, runId || b.runId)).join("")}
  </section>`;
}

function sentInfo(bug) {
  const sent = (bug.hold && bug.hold.sent) || bug.applied || {};
  return `${badge("needinfo", sent.after || "NeedInfo")}<div class="sub">gửi ${esc(fmtTime(sent.at))}${sent.attached ? ` · ${sent.attached} ảnh` : ""}, chờ tester</div>`;
}

function bugzillaCell(bug) {
  switch (bug.state) {
    case "applied": return `${badge("done", bug.applied.after || bug.applied.result)}${bug.applied.attached ? `<div class="sub">${bug.applied.attached} ảnh</div>` : ""}`;
    case "sent": return sentInfo(bug);
    case "pending": return `<span class="warn-text">Chưa chuyển</span>`;
    case "needinfo": return `<span class="warn-text">Chưa gửi</span>${bug.held ? `<div class="sub">đang giữ</div>` : ""}`;
    case "question": return `<span class="warn-text">Chờ bạn</span>`;
    case "newer": return `<a href="#/run/${esc(bug.newer.runId)}">Lượt sau: ${esc(ACTION[bug.newer.action] ?? bug.newer.action)}</a>`;
    case "answered": return `<span class="muted">Bạn đã trả lời</span>`;
    case "skipped": return `<span class="muted">Để sau</span>`;
    case "released": return `<span class="muted">Xử lý lại ở lượt sau</span>`;
    default: return "";
  }
}

function runImages(runId, names) {
  if (!names || !names.length) return "";
  return `<div class="thumbs small">${names.map(n => `<a class="thumb" href="/api/runs/${esc(runId)}/images/${esc(n)}" target="_blank" rel="noopener"><img src="/api/runs/${esc(runId)}/images/${esc(n)}" alt="ảnh"></a>`).join("")}</div>`;
}

const projectInput = p => (p ? (localProjects.some(l => l.path === p.path) ? p.name : p.path) : "");

function navigateNew(prefill) {
  pendingPrefill = prefill;
  if (location.hash === "#/new") route(); else location.hash = "#/new";
}

// ---- home ---------------------------------------------------------------------------------------

function projectCard(p) {
  return `<a class="card" href="#/project/${esc(p.key)}">
    <div class="card-title"><span>${bug()}${esc(p.name)}</span>${p.active ? badge("fixing", "Đang sửa") : ""}</div>
    <div class="muted small path">${esc(p.path)}</div>
    <div class="stats">
      <span><b>${p.bugs}</b> bug</span><span><b>${p.runs}</b> lượt</span>
      ${p.approvals ? `<span class="warn-text"><b>${p.approvals}</b> agent xin phép</span>` : ""}
      ${p.waiting ? `<span class="warn-text"><b>${p.waiting}</b> chờ bạn trả lời</span>` : ""}
      ${p.pendingApply ? `<span class="warn-text"><b>${p.pendingApply}</b> chờ chuyển trạng thái</span>` : ""}
      ${p.holds ? `<span class="warn-text"><b>${p.holds}</b> NeedInfo chưa gửi</span>` : ""}
      ${p.sent ? `<span><b>${p.sent}</b> chờ tester</span>` : ""}
    </div>
    <div class="muted small">Gần nhất ${esc(fmtTime(p.lastAt))} · ${esc(fmtSize(p.size))}</div>
  </a>`;
}

function renderHome() {
  const o = overview;
  if (!o.projects.length && !o.orphans.length) { // first use: straight to the form
    view = { name: "new" };
    renderSidebar();
    return renderNew();
  }
  const s = o.storage;
  const sum = key => o.projects.reduce((n, p) => n + (Number(p[key]) || 0), 0);
  const running = o.projects.filter(p => p.active).length;
  const waiting = sum("waiting") + sum("pendingApply");
  const asks = sum("approvals");
  const [mode, title] = asks ? ["wait", cap(`${hey()}agent đang chờ bạn cho phép ${asks} việc!`)]
    : waiting ? ["wait", cap(`${hey()}${waiting} bug đang chờ bạn quyết định!`)]
    : running ? ["fix", `Mình đang sửa bug ở ${running} dự án…`] : ["idle", `Chào ${who()}, hôm nay sửa bug nào?`];
  paint(`
    ${hero(mode, title, `${o.projects.length} dự án · ${s.runs} lượt chạy · ${sum("bugs")} bug đã qua tay trợ lý`, `
      <div class="actions"><a class="button cta" href="#/new">+ Sửa bug mới</a></div>`)}
    <div class="cards">${o.projects.map(projectCard).join("")}</div>
    ${o.orphans.length ? `<section class="panel"><h3>Lượt chưa rõ dự án (${o.orphans.length})</h3>
      <ul class="plain">${o.orphans.map(r => `<li><a href="#/run/${esc(r.id)}">${esc(fmtTime(r.createdAt))} · ${esc(shortLink(r.link))}</a> ${statusBadge(r.status)}</li>`).join("")}</ul></section>` : ""}
    ${storagePanel({ total: s.total, uploads: s.uploads, freeRuns: s.freeable.runs, freeSize: s.freeable.size, key: null })}`);
}

// ---- project ------------------------------------------------------------------------------------

function projectBugRows(p) {
  const test = (FILTERS.find(f => f[0] === projectFilter) || FILTERS[0])[2];
  const rows = p.bugs.filter(test);
  if (!rows.length) return `<tr><td colspan="5" class="empty">Không có bug nào.</td></tr>`;
  return rows.map(b => {
    const note = b.action === "ask" || (b.action === "needinfo" && b.state !== "sent") ? b.question || b.comment : (b.applied && b.applied.comment) || b.comment;
    return `<tr class="state-${esc(b.state)}">
      <td class="id">${bugLink(b)}</td>
      <td>${esc(b.summary)}<div class="sub note">${esc(note)}</div>${b.userAnswer ? `<div class="sub">Bạn: ${esc(b.userAnswer)}</div>` : ""}</td>
      <td>${actionBadge(b.action)}</td>
      <td>${b.state === "question" ? `<a href="#/run/${esc(b.runId)}">Chờ bạn trả lời</a>` : bugzillaCell(b)}</td>
      <td class="nowrap">${b.runId ? `<a href="#/run/${esc(b.runId)}">${esc(fmtTime(b.runAt))}</a>` : `<span class="muted">lượt đã xoá</span>`}</td>
    </tr>`;
  }).join("");
}

function projectFilters(p) {
  return FILTERS.map(([id, label, test]) => {
    const n = p.bugs.filter(test).length;
    if (!n && id !== "all" && id !== projectFilter) return "";
    return `<button class="chip ${projectFilter === id ? "on" : ""}" data-do="filter" data-filter="${id}">${esc(label)} <b>${n}</b></button>`;
  }).join("");
}

function renderProject(p) {
  projectData = p;
  const waitingRuns = p.runs.filter(r => r.waiting);
  const reviewRuns = p.runs.filter(r => r.pendingApply && !ACTIVE.has(r.status));
  const activeRuns = p.runs.filter(r => ACTIVE.has(r.status));
  const unsent = p.bugs.filter(b => b.state === "needinfo");
  const sent = p.bugs.filter(b => b.state === "sent");
  const freeable = p.runs.filter(r => FINISHED.has(r.status) && !r.compactedAt && r.media > 0);
  const attention = [
    ...activeRuns.map(r => `<li>${statusBadge(r.status)} <a href="#/run/${esc(r.id)}">Lượt ${esc(fmtTime(r.createdAt))} · ${esc(shortLink(r.link))}</a></li>`),
    ...waitingRuns.map(r => `<li><a href="#/run/${esc(r.id)}">Lượt ${esc(fmtTime(r.createdAt))} · ${esc(shortLink(r.link))}</a>: <b>${r.waiting}</b> bug chờ bạn trả lời</li>`),
    ...reviewRuns.map(r => `<li><a href="#/run/${esc(r.id)}">Lượt ${esc(fmtTime(r.createdAt))} · ${esc(shortLink(r.link))}</a>: <b>${r.pendingApply}</b> bug chờ chuyển trạng thái</li>`),
  ];
  paint(`
    <nav class="crumbs"><a href="#/">Tổng quan</a> › <span>${esc(p.name)}</span></nav>
    <div class="page-head">
      <div><h1>${esc(p.name)}</h1>
        <div class="muted">${esc(p.path)}${p.branch ? " · nhánh " + esc(p.branch) : ""}${p.products.length ? " · product: " + esc(p.products.join(", ")) : ""}${p.exists ? "" : " · không còn trên máy"}</div></div>
      <div class="actions">
        <button class="button" data-do="new-run">+ Lượt mới</button>
        ${p.runs[0] ? `<button class="button ghost" data-do="rerun-last" title="${esc(p.runs[0].link)}">Chạy lại link gần nhất</button>` : ""}
      </div>
    </div>
    <div class="chips stats-row">
      <span class="chip static"><b>${p.bugs.length}</b> bug</span>
      <span class="chip static"><b>${p.runs.length}</b> lượt</span>
      <span class="chip static"><b>${p.bugs.filter(b => b.action === "fixed").length}</b> đã sửa</span>
      <span class="chip static"><b>${unsent.length}</b> NeedInfo chưa gửi</span>
      <span class="chip static"><b>${sent.length}</b> chờ tester</span>
      <span class="chip static">${esc(fmtSize(p.size))}</span>
    </div>
    ${attention.length ? `<section class="panel attention"><h3>Việc chờ bạn</h3><ul class="plain">${attention.join("")}</ul></section>` : ""}
    ${needinfoPanel(unsent, p.key, null)}
    ${sent.length ? `<details class="panel" ${keepOpen("sent-" + p.key)}><summary><b>Đã gửi NeedInfo, chờ tester (${sent.length})</b></summary>
      <p class="muted">Khi tester trả lời (comment hoặc reopen trên Bugzilla), mình sẽ xử lý lại bug ở lượt sau của dự án.</p>
      <ul class="plain">${sent.map(b => `<li>${bugTitle(b)} · gửi ${esc(fmtTime(((b.hold && b.hold.sent) || b.applied || {}).at))}
        <button class="button ghost small" data-do="release" data-key="${esc(p.key)}" data-bug="${esc(b.id)}">Xử lý lại ở lượt sau</button></li>`).join("")}</ul></details>` : ""}
    <section class="panel">
      <div class="panel-head"><h3>Bug của dự án</h3><div class="chips">${projectFilters(p)}</div></div>
      <p class="muted small">Mỗi bug một dòng, theo quyết định mới nhất qua các lượt.</p>
      <div class="table-wrap"><table><thead><tr><th>Bug</th><th>Tiêu đề / comment</th><th>Quyết định</th><th>Bugzilla</th><th>Lượt</th></tr></thead>
        <tbody id="project-bugs">${projectBugRows(p)}</tbody></table></div>
    </section>
    <section class="panel">
      <h3>Lượt chạy (${p.runs.length})</h3>
      ${p.runs.length ? `<div class="table-wrap"><table><thead><tr><th>Lượt</th><th>Link</th><th>Trạng thái</th><th>Bug</th><th>Chi phí</th><th>Dung lượng</th><th></th></tr></thead><tbody>
        ${p.runs.map(r => `<tr>
          <td class="nowrap"><a href="#/run/${esc(r.id)}">${esc(fmtTime(r.createdAt))}</a></td>
          <td>${esc(shortLink(r.link))}</td>
          <td>${statusBadge(r.status)}${r.approvals ? `<div class="sub warn-text">${r.approvals} việc xin phép</div>` : ""}${r.autoApply ? "" : `<div class="sub">không tự chuyển trạng thái</div>`}${r.testerVoice ? "" : `<div class="sub">comment chỉ có nội dung</div>`}${r.fullAccess ? `<div class="sub danger-text">toàn quyền</div>` : ""}</td>
          <td>${r.bugCount}${r.held ? `<div class="sub">${r.held} đang giữ</div>` : ""}</td>
          <td class="nowrap">${esc(usage(r))}</td>
          <td class="nowrap">${esc(fmtSize(r.size))}${r.compactedAt ? `<div class="sub">đã giải phóng</div>` : ""}</td>
          <td class="row-actions">${ACTIVE.has(r.status) ? "" : `
            ${!r.compactedAt && r.media > 0 ? `<button class="button ghost small" data-do="compact-run" data-run="${esc(r.id)}" data-size="${r.media}">Giải phóng</button>` : ""}
            <button class="button ghost small danger-text" data-do="delete-run" data-run="${esc(r.id)}">Xoá</button>`}</td>
        </tr>`).join("")}</tbody></table></div>` : `<div class="empty">Chưa có lượt nào.</div>`}
    </section>
    ${storagePanel({ total: p.size, uploads: 0, freeRuns: freeable.length, freeSize: freeable.reduce((n, r) => n + r.media, 0), key: p.key })}`);
}

async function loadProject(key, quiet = false) {
  try {
    const data = await api(`/projects/${key}`);
    if (view.name !== "project" || view.key !== key) return;
    guarded(() => renderProject(data));
  } catch (error) {
    if (!quiet) main.innerHTML = `<div class="panel error-box">${esc(error.message)}</div>`;
  }
}

// ---- new run ------------------------------------------------------------------------------------

function renderNew(prefill = {}) {
  if (prefill.request !== undefined) { drafts.set("new:request", prefill.request); drafts.set("new:request:images", []); }
  const info = config.engineInfo || {};
  const selected = prefill.engine || config.engine;
  const defaults = info[selected] || config;
  const autoApply = prefill.autoApply ?? config.autoApply;
  const testerVoice = prefill.testerVoice ?? config.testerVoice ?? true;
  const fullAccess = prefill.fullAccess === true; // never on by default, nor carried by Chạy lại
  paint(`
    <div class="page-head"><div class="head-bot">${robot("happy")}<div><h1>Sửa bug mới</h1>
      <div class="tag">Bạn dán link, mình lo phần còn lại.</div>
      <p class="muted">Dán link Bugzilla (một bug, nhiều bug hoặc link list/saved search) và chọn dự án. Mình sửa những bug đã rõ; bug cần thêm thông tin hoặc cần bạn quyết định sẽ được đưa lên để bạn trả lời.</p></div></div></div>
    <form id="new-run" class="panel">
      <label class="field"><span class="label">Link Bugzilla</span>
        <textarea name="link" rows="3" required placeholder="http://bugzilla…/show_bug.cgi?id=12345 hoặc …/buglist.cgi?… (nhiều link: mỗi dòng một link)">${esc(prefill.link || "")}</textarea>
      </label>
      <label class="field"><span class="label">Dự án trên máy</span>
        <span class="input-row"><input type="text" name="project" list="project-list" value="${esc(prefill.project || "")}" placeholder="Tên thư mục (vd: my-game) hoặc đường dẫn">
          <button type="button" class="button ghost" data-do="pick-project" title="Mở hộp chọn thư mục của máy">Chọn…</button></span>
        <datalist id="project-list">${localProjects.map(p => `<option value="${esc(p.name)}">${esc(p.path)}${p.branch ? " · " + esc(p.branch) : ""}${p.products.length ? " · " + esc(p.products.join(", ")) : ""}</option>`).join("")}</datalist>
        <small>Để trống: dùng repo đã gắn với product của bug (nếu có).${config.projectRoots.length ? "" : ` Mẹo: vào <a href="#/settings">Cài đặt</a> chọn thư mục chứa các repo game để mình gợi ý dự án.`}</small>
      </label>
      <div class="field"><span class="label">Dặn dò thêm (tuỳ chọn)</span>
        ${imgField("new:request", `<textarea name="request" rows="3" data-draft="new:request" placeholder="Ví dụ: chỉ sửa bug UI; không đổi trạng thái bug màn Shop; ưu tiên bug Major…">${esc(drafts.get("new:request", ""))}</textarea>`)}
      </div>
      <label class="toggle">
        <input type="checkbox" name="autoApply" ${autoApply ? "checked" : ""}>
        <span><b>Tự động chuyển trạng thái trên Bugzilla</b>
          <small>Bug đã rõ (Đã sửa / Làm sau / Không phải lỗi) được chuyển trạng thái kèm comment ngay khi sửa xong.
          Bỏ chọn: sửa xong mình sẽ dừng lại chờ bạn xem, sửa comment nếu cần, rồi bạn tự bấm chuyển từng bug hoặc tất cả.</small></span>
      </label>
      <label class="toggle">
        <input type="checkbox" name="testerVoice" ${testerVoice ? "checked" : ""}>
        <span><b>Thêm lời chào và cảm ơn trong comment gửi tester</b>
          <small>Comment có câu chào gọi tên người tạo bug trước nội dung và câu cảm ơn sau nội dung, ví dụ: “Chào Linh, mình đã sửa lỗi này: … Nhờ Linh kiểm tra lại giúp nhé.”
          Bỏ chọn: comment chỉ có nội dung.</small></span>
      </label>
      ${fullAccessToggle(fullAccess, true)}
      <div class="row agent-row">
        <label class="field"><span class="label">Engine</span><select name="engine">${engineOptions(selected)}</select></label>
        <div class="field"><span class="label">Model <button type="button" class="linkish small" data-do="refresh-models" title="Hỏi lại CLI danh sách model">↻ tải lại</button></span>
          <select name="modelPick" aria-label="Model"></select>
          <input type="text" name="model" hidden placeholder="Tên model, vd: claude-opus-5-5">
        </div>
        <label class="field"><span class="label">Effort</span><select name="effort"></select></label>
      </div>
      <small class="muted model-hint"></small>
      <div class="actions"><button class="button cta" type="submit">▶ Bắt đầu sửa bug</button></div>
      <p id="form-error" class="error-box"></p>
    </form>`);
  const form = main.querySelector("#new-run");
  setAgentFields(form, selected, prefill.model ?? defaults.model ?? "", prefill.effort ?? defaults.effort ?? "");
  bindAgentFields(form);
}

// "Toàn quyền" (a run's fullAccess): what each agent may do without asking, on and off. full: the
// new-run form's long text; the continue form points back to it.
function fullAccessToggle(checked, full) {
  return `<label class="toggle risky">
        <input type="checkbox" name="fullAccess" ${checked ? "checked" : ""}>
        <span><b>Toàn quyền: agent chạy mọi lệnh, không hỏi</b>
          <small>${full
            ? `Không chọn (nên dùng): Claude Code hỏi bạn ngay trên trang lượt chạy trước việc cần duyệt (nút Cho phép / Bỏ qua); Codex chạy trong sandbox, lệnh bị chặn thì bỏ qua và làm tiếp; Antigravity bị chặn lệnh thì mình tự cho agent làm tiếp, bỏ qua lệnh đó.
          Chọn: không sandbox, không hỏi gì: agent đọc, sửa, xoá file và chạy lệnh (cả lệnh dùng mạng) trên máy bạn với quyền của bạn. Chỉ bật với repo bạn tin.`
            : "Không sandbox, không hỏi gì (giải thích ở trang Sửa bug mới). Chỉ bật với repo bạn tin."}</small>
          <small class="risky-on">Lượt này agent có toàn quyền trên máy bạn: xem kỹ git diff trước khi commit nhé.</small></span>
      </label>`;
}

const engineOptions = selected => (config.engines || []).map(e => {
  const missing = ((config.engineInfo || {})[e] || {}).available === false;
  return `<option value="${esc(e)}" ${e === selected ? "selected" : ""} ${missing ? "disabled" : ""}>${esc(engineLabel(e))}${missing ? " (chưa cài)" : ""}</option>`;
}).join("");

// Engine / model / effort fields of a form (new run, continue). Model names differ per engine:
// switching engine resets model and effort to that engine's defaults.
function bindAgentFields(form, onChange = () => {}) {
  const info = config.engineInfo || {};
  form.engine.addEventListener("change", () => {
    const d = info[form.engine.value] || {};
    setAgentFields(form, form.engine.value, d.model || "", d.effort || "");
    onChange();
  });
  form.modelPick.addEventListener("change", () => {
    setAgentFields(form, form.engine.value, form.modelPick.value, form.effort.value);
    if (form.modelPick.value === CUSTOM) form.model.focus();
    onChange();
  });
  form.model.addEventListener("change", () => { setAgentFields(form, form.engine.value, form.model.value, form.effort.value); onChange(); });
  form.effort.addEventListener("change", onChange);
}

// ---- model picker: the lists come from each agent CLI (GET /api/models), like their editor pickers ----

const modelLists = new Map(); // engine -> { models, defaultLabel, defaultEfforts, error }
const modelLoads = new Map(); // engine -> pending fetch
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CUSTOM = "__custom";

function loadModels(engine, refresh = false) {
  if (!refresh && (modelLists.has(engine) || modelLoads.has(engine))) return modelLoads.get(engine) || Promise.resolve(modelLists.get(engine));
  const load = api(`/models?engine=${encodeURIComponent(engine)}${refresh ? "&refresh=1" : ""}`)
    .catch(error => ({ models: [], error: error.message }))
    .then(list => { modelLists.set(engine, list); modelLoads.delete(engine); return list; });
  modelLoads.set(engine, load);
  return load;
}

// Fills the model and effort selects for an engine, keeping the given model/effort when possible.
// model CUSTOM = the user picked "Khác…": show the name field even while it is empty.
function setAgentFields(form, engine, model, effort) {
  const list = modelLists.get(engine);
  const pick = form.querySelector("select[name=modelPick]");
  const custom = form.querySelector("input[name=model]");
  const effortSelect = form.querySelector("select[name=effort]");
  const hint = form.querySelector(".model-hint");
  const wantsCustom = model === CUSTOM;
  if (wantsCustom) model = custom.value.trim();
  const models = (list && list.models) || [];
  const entry = wantsCustom ? null : models.find(m => m.value === model);
  const isCustom = wantsCustom || (Boolean(model) && !entry && Boolean(list)); // while loading, keep the model as it is
  pick.innerHTML = [
    `<option value="">Mặc định${list && list.defaultLabel ? ` (${esc(list.defaultLabel)})` : " của engine"}</option>`,
    ...models.map(m => `<option value="${esc(m.value)}">${esc(m.label)}</option>`),
    !list && model ? `<option value="${esc(model)}">${esc(model)}</option>` : "",
    !list ? `<option value="" disabled>Đang hỏi ${esc(engineLabel(engine))} danh sách model…</option>` : "",
    `<option value="${CUSTOM}">Khác… (gõ tên model)</option>`,
  ].join("");
  pick.value = isCustom ? CUSTOM : model || "";
  custom.hidden = !isCustom;
  custom.value = isCustom ? model : "";
  // The efforts this model accepts; [] = none to choose (Antigravity puts the effort in the model name).
  const efforts = entry ? entry.efforts : !model && list ? list.defaultEfforts : null;
  const values = Array.isArray(efforts) ? efforts : EFFORTS;
  effortSelect.innerHTML = ["", ...values].map(e => `<option value="${esc(e)}">${e ? esc(e) + (entry && e === entry.defaultEffort ? " (mặc định của model)" : "") : "mặc định"}</option>`).join("");
  effortSelect.value = values.includes(effort) ? effort : "";
  effortSelect.disabled = Array.isArray(efforts) && !efforts.length && Boolean(entry);
  hint.textContent = engineType(engine) === "mock" ? "mock: chạy thử giao diện, không sửa code."
    : list && list.error ? `Không lấy được danh sách model từ CLI (${list.error}): bạn chọn "Khác…" để gõ tên nhé.`
      : entry ? [entry.value, entry.description, !effortSelect.disabled ? "" : engineType(engine) === "antigravity" ? "effort đã nằm trong tên model" : "model này không chỉnh effort"].filter(Boolean).join(" · ")
        : isCustom ? "Tên model được truyền thẳng vào --model của CLI." : "";
  if (!list) loadModels(engine).then(() => { if (form.isConnected && form.engine.value === engine) setAgentFields(form, engine, currentModel(form), form.effort.value || effort); });
}

const engineType = name => ((config.engineInfo || {})[name] || {}).type || name;
const currentModel = form => (form.modelPick.value === CUSTOM ? form.model.value.trim() : form.modelPick.value);

async function submitNewRun(form) {
  const data = new FormData(form);
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const run = await api("/runs", { method: "POST", body: {
      link: data.get("link"), project: data.get("project"), request: data.get("request"), images: imagesOf("new:request"),
      engine: data.get("engine"), model: currentModel(form), effort: data.get("effort") || "", autoApply: data.get("autoApply") === "on", testerVoice: data.get("testerVoice") === "on",
      fullAccess: data.get("fullAccess") === "on",
    } });
    drafts.clear("new:request");
    location.hash = "#/run/" + run.id;
  } catch (error) {
    if (error.status === 401) {
      // Signed out meanwhile (in another tab, say): sign in, then this form comes back as it was.
      pendingPrefill = { link: data.get("link"), project: data.get("project"), engine: data.get("engine"), model: currentModel(form),
        effort: data.get("effort") || "", autoApply: data.get("autoApply") === "on", testerVoice: data.get("testerVoice") === "on",
        fullAccess: data.get("fullAccess") === "on" };
      config.account = account = null;
      renderAccount();
      route();
      return;
    }
    form.querySelector("#form-error").textContent = error.message;
    button.disabled = false;
  }
}

// ---- Bugzilla account: each person signs in with their own; the script keeps it on this machine ----

// The login page asks only for a login and a password: the Bugzilla is the one of the config
// (bugzillaUrl). Links are pasted in the new-run form, once signed in.
function renderLogin() {
  const server = config.bugzillaServer || "";
  // A new-run form sent while signed out (in another tab, say) comes back after signing in.
  const waiting = Boolean(pendingPrefill && String(pendingPrefill.link || "").trim());
  paint(`
    <div class="page-head"><div class="head-bot">${robot("happy")}<div><h1>Đăng nhập Bugzilla</h1>
      <div class="tag">Chào bạn! Mình là Bugzilla Fixer.</div>
      <p class="muted">Mình đọc bug và cập nhật trạng thái bằng chính tài khoản Bugzilla của bạn${server ? ` ở <code>${esc(server.replace(/^https?:\/\//, ""))}</code>` : ""}, nên bạn đăng nhập một lần trước nhé.</p></div></div></div>
    ${server ? `<form id="login" class="panel login-form">
      ${waiting ? `<p class="waiting">Đăng nhập lại xong, mình mở lại form <b>Sửa bug mới</b> như lúc nãy.</p>` : ""}
      <label class="field"><span class="label">Tài khoản</span>
        <input type="text" name="login" required autocomplete="username" spellcheck="false" placeholder="Email đăng nhập Bugzilla"></label>
      <label class="field"><span class="label">Mật khẩu</span>
        <input type="password" name="password" required autocomplete="current-password">
        <small class="caps" hidden>Caps Lock đang bật.</small></label>
      <div class="actions"><button class="button cta" type="submit">▶ Đăng nhập</button></div>
      <p id="form-error" class="error-box"></p>
      <p class="muted small-print">Mật khẩu chỉ lưu trên máy bạn, trong <code>~/.config/bugzilla-kit/config.json</code> (chỉ tài khoản máy của bạn đọc được), và chỉ được gửi tới Bugzilla.</p>
    </form>` : `<div class="panel error-box">Chưa có địa chỉ Bugzilla: bạn đặt <code>"bugzillaUrl"</code> trong <code>config.json</code> rồi khởi động lại trợ lý nhé.</div>`}`);
  const password = main.querySelector("form#login input[name=password]");
  if (!password) return;
  // A wrong password typed with Caps Lock on counts towards Bugzilla's lockout too.
  const caps = main.querySelector("form#login .caps");
  const watch = event => { if (event.getModifierState) caps.hidden = !event.getModifierState("CapsLock"); };
  password.addEventListener("keydown", watch);
  password.addEventListener("keyup", watch);
  main.querySelector("form#login input[name=login]").focus();
}

async function submitLogin(form) {
  const data = new FormData(form);
  const button = form.querySelector("button[type=submit]");
  const error = form.querySelector("#form-error");
  error.textContent = "";
  button.disabled = true;
  button.classList.add("busy");
  try {
    const r = await api("/account/login", { method: "POST", body: { login: data.get("login"), password: data.get("password") } });
    config.account = account = r.account;
    renderAccount();
    toast(`Chào ${who()}! Bạn đã đăng nhập Bugzilla.`, "ok");
    // First time on this machine: the game folders next. A form sent while signed out comes back;
    // otherwise the page asked for before signing in.
    if (!config.projectRoots.length && !localProjects.length) {
      if (location.hash !== "#/settings") location.hash = "#/settings"; else route();
    } else if (pendingPrefill) navigateNew(pendingPrefill);
    else route();
  } catch (e) {
    if (!form.isConnected) return;
    error.textContent = e.message;
    button.disabled = false;
    button.classList.remove("busy");
    // Ready to type the password again (Bugzilla does not say which of the two was wrong).
    form.password.focus();
    form.password.select();
  }
}

// The top bar: the account in use (or what is missing), and the way out.
const logoutButton = document.getElementById("logout");
const newButton = document.getElementById("new-btn"); // links are pasted once signed in
function renderAccount() {
  const status = document.getElementById("skill-status");
  status.className = !config.skillFound ? "bad" : account ? "ok" : "";
  status.title = account ? `${account.login} @ ${account.server}` : config.skillDir;
  status.firstElementChild.textContent = !config.skillFound ? `Không thấy skill tại ${config.skillDir}`
    : account ? `${account.name || account.login} · ${account.server.replace(/^https?:\/\//, "")}` : "Chưa đăng nhập Bugzilla";
  logoutButton.hidden = !account;
  newButton.hidden = !account;
}

function logout(button) {
  const running = overview && overview.projects.some(p => p.active);
  if (!confirm(`Đăng xuất tài khoản Bugzilla ${account.login}?${running ? "\nĐang có lượt chạy: lượt đó chỉ cập nhật được Bugzilla khi bạn đăng nhập lại." : ""}`)) return undefined;
  return withBusy(button, async () => {
    await api("/account/logout", { method: "POST" });
    config.account = account = null;
    renderAccount();
    toast("Bạn đã đăng xuất Bugzilla.", "ok");
    route();
  });
}
logoutButton.addEventListener("click", () => logout(logoutButton));

// ---- settings: the game folders (picked with the system's dialog), the agents, the account ----------

function renderSettings(data) {
  const roots = data.projectRoots || [];
  const engines = (config.engines || []).filter(e => engineType(e) !== "mock");
  const example = config.platform === "win32" ? "D:\\Games" : "~/Games";
  paint(`
    <div class="page-head"><div class="head-bot">${robot("happy")}<div><h1>Cài đặt</h1>
      <div class="tag">${roots.length ? "Mọi thứ trên máy bạn." : "Còn một bước nữa thôi!"}</div>
      <p class="muted">${roots.length ? "Thư mục mình tìm repo game, các agent trên máy và tài khoản Bugzilla."
        : "Bạn chọn thư mục chứa các repo game (hoặc chính một repo game) để mình gợi ý dự án khi bạn dán link."}</p></div></div></div>
    <section class="panel">
      <h3>Thư mục chứa các repo game</h3>
      ${roots.length ? `<ul class="plain roots">${roots.map(r => `<li><code>${esc(r)}</code>
        <button type="button" class="button ghost small" data-do="remove-root" data-root="${esc(r)}">Bỏ</button></li>`).join("")}</ul>`
        : `<p class="muted">Chưa có thư mục nào.</p>`}
      <div class="actions"><button type="button" class="button cta" data-do="pick-root">+ Chọn thư mục…</button></div>
      <div class="input-row"><input type="text" name="root" placeholder="hoặc dán đường dẫn, ví dụ ${esc(example)}" spellcheck="false">
        <button type="button" class="button ghost" data-do="add-root">Thêm</button></div>
      <h4>Dự án mình thấy (${data.projects.length})</h4>
      ${data.projects.length ? `<ul class="plain">${data.projects.map(p => `<li><b>${esc(p.name)}</b>
        <span class="muted">${esc(p.path)}${p.branch ? " · " + esc(p.branch) : ""}</span></li>`).join("")}</ul>`
        : `<p class="muted">Chưa thấy repo git nào. Mình tìm trong chính thư mục bạn chọn và các thư mục con trực tiếp của nó.</p>`}
    </section>
    <section class="panel">
      <h3>Agent trên máy</h3>
      <ul class="plain">${engines.map(e => {
        const ok = ((config.engineInfo || {})[e] || {}).available !== false;
        return `<li>${badge(ok ? "done" : "error", ok ? "đã cài" : "chưa cài")} <b>${esc(engineLabel(e))}</b></li>`;
      }).join("")}</ul>
      <p class="muted">Agent chạy bằng tài khoản của chính bạn. Cài và đăng nhập CLI của agent theo README, rồi khởi động lại trợ lý.</p>
    </section>
    <section class="panel">
      <h3>Tài khoản Bugzilla</h3>
      <p><b>${esc(account.name || account.login)}</b> <span class="muted">${esc(account.login)} · ${esc(account.server)}</span></p>
      <div class="actions"><button type="button" class="button ghost" data-do="logout">Đăng xuất</button></div>
    </section>
    ${roots.length ? `<div class="actions"><a class="button cta" href="#/new">▶ Sửa bug thôi</a></div>` : ""}`);
}

async function saveRoots(roots) {
  const data = await api("/settings", { method: "POST", body: { projectRoots: roots } });
  config.projectRoots = data.projectRoots;
  localProjects = data.projects;
  if (view.name === "settings") renderSettings(data);
  toast(`Đã lưu. Mình thấy ${data.projects.length} dự án.`, "ok");
}

// The system's folder dialog opens on this machine; the browser waits for the answer (null: cancelled).
async function pickFolder(purpose) {
  toast("Mình đã mở hộp chọn thư mục (nếu không thấy, nó có thể nằm sau cửa sổ trình duyệt).");
  return (await api("/pick-folder", { method: "POST", body: { purpose } })).path;
}

// ---- run ----------------------------------------------------------------------------------------

function stepsOf(run) {
  const last = run.status === "waiting" ? "waiting" : run.status === "review" ? "review" : "done";
  const order = ["fetching", "fixing", "applying", last];
  const labels = {
    fetching: "Tải bug", fixing: `Sửa bug${run.round > 1 ? " (vòng " + run.round + ")" : ""}`, applying: "Cập nhật Bugzilla",
    waiting: "Chờ bạn trả lời", review: "Chờ bạn duyệt", done: "Xong",
  };
  const index = order.indexOf(run.status);
  return order.map((s, i) => {
    const cls = s === run.status ? "on" : (index > i || run.status === "done" ? "done" : "");
    return `<span class="step ${cls}">${esc(labels[s])}</span>`;
  }).join("");
}

// What the robot does while a run is in each status.
const RUN_SCENES = {
  fetching: ["scan", () => "Đang tải bug từ Bugzilla…"], fixing: ["fix", () => "Mình đang sửa bug…"],
  applying: ["send", () => "Đang cập nhật kết quả lên Bugzilla"], waiting: ["wait", () => cap(`${hey()}cần bạn trả lời vài câu!`)],
  review: ["review", () => "Bạn duyệt rồi cho chuyển trạng thái nhé"], done: ["done", () => cap(`${hey()}bug đã dọn sạch!`)],
  error: ["fail", () => "Ối… có lỗi rồi"], cancelled: ["sleep", () => "Đã huỷ lượt này"], interrupted: ["fail", () => "Việc bị gián đoạn giữa chừng"],
};

// needYou: bugs waiting for the user (questions, or decisions not on Bugzilla yet).
function runHero(run, needYou) {
  const asks = run.status === "fixing" ? (run.approvals || []).length : 0;
  const [mode, line] = asks ? ["wait", () => cap(`${hey()}agent đang xin phép bạn!`)] : RUN_SCENES[run.status] || ["idle", () => STATUS[run.status] || run.status];
  const title = line();
  const total = run.bugs.length;
  const left = run.bugs.filter(b => !b.action).length;
  const sub = asks ? `${asks} việc chờ bạn bấm Cho phép hoặc Bỏ qua ngay bên dưới` : {
    fetching: "Kéo bug, comment, ảnh và video đính kèm",
    fixing: `Vòng ${run.round || 1} · ${engineLabel(run.options.engine)}${run.options.model ? " · " + run.options.model : ""}`,
    applying: "Chuyển trạng thái và gửi comment cho tester",
    waiting: `${needYou} bug cần bạn trả lời để mình sửa tiếp`,
    review: `${needYou} bug chờ bạn cho chuyển trạng thái trên Bugzilla`,
    done: `Đã sửa xong ${run.bugs.filter(b => b.action === "fixed").length} bug · ${usage(run)}`,
  }[run.status] || (run.resume ? "Code đã sửa vẫn còn trong repo: bạn cho làm tiếp được, kể cả với model khác" : "");
  // HP of the bug pile: bugs the agent has not decided yet.
  const hp = total ? `<div class="hp"><span>HP bug</span>
    <div class="hp-bar ${left && left / total <= 0.25 ? "low" : ""}"><i style="--hp:${Math.round((left / total) * 100)}%"></i></div><b>${left}/${total}</b></div>` : "";
  return hero(mode, title, sub, `${hp}<div class="steps">${stepsOf(run)}</div>`);
}

const radio = (base, value, mode, label) =>
  `<label><input type="radio" name="${esc(base)}:mode" data-draft="${esc(base)}:mode" value="${value}" ${mode === value ? "checked" : ""}> ${esc(label)}</label>`;

function questionCard(run, bug) {
  const base = `q:${run.id}:${bug.id}`;
  const needinfo = bug.action === "needinfo";
  let mode = drafts.get(base + ":mode", "answer");
  if (mode === "tester" && !needinfo) mode = "answer";
  return `
    <div class="question" data-bug="${esc(bug.id)}">
      <h4>${bugTitle(bug)} ${actionBadge(bug.action)}</h4>
      <div class="say">${robotHead("think")}<div class="ask-text">${esc(bug.question || bug.comment || "Mình cần thêm thông tin cho bug này.")}</div></div>
      <div class="modes">
        ${radio(base, "answer", mode, "Trả lời để mình sửa tiếp")}
        ${needinfo ? radio(base, "tester", mode, "Gửi NeedInfo cho tester") : ""}
        ${radio(base, "skip", mode, "Để sau (không đổi gì)")}
      </div>
      <div class="field" data-for="answer" ${mode === "answer" ? "" : "hidden"}><span class="label">Câu trả lời của bạn</span>
        ${imgField(base + ":text", `<textarea rows="3" data-draft="${esc(base)}:text" placeholder="Ví dụ: Chỉ hiện ở Lobby; dùng khung giống user; … (dán ảnh minh hoạ nếu cần)">${esc(drafts.get(base + ":text", ""))}</textarea>`)}</div>
      ${needinfo ? `<div class="field" data-for="tester" ${mode === "tester" ? "" : "hidden"}><span class="label">Comment gửi tester</span>
        ${imgField(base + ":comment", `<textarea rows="4" data-draft="${esc(base)}:comment">${esc(drafts.get(base + ":comment", (bug.hold && bug.hold.comment) || bug.comment))}</textarea>`)}</div>
        <small class="muted" data-for="skip" ${mode === "skip" ? "" : "hidden"}>Bug chuyển sang mục <b>NeedInfo chưa gửi</b>: vẫn gửi được cho tester bất cứ lúc nào, và mình không động vào nó ở lượt sau cho tới khi có thông tin mới.</small>` : ""}
    </div>`;
}

// ---- the agent's permission requests: Claude Code asks before what its mode leaves to a person ----

function approvalsPanel(run) {
  const list = run.approvals || [];
  if (!list.length) return "";
  return `<section class="panel attention approvals">
    <h3>Agent xin phép (${list.length})</h3>
    <p class="muted">Agent đang dừng chờ bạn. <b>Cho phép</b>: làm đúng việc này, một lần. <b>Bỏ qua</b>: agent không làm việc này, làm tiếp phần còn lại và ghi lại trong tóm tắt.</p>
    ${list.map(a => `<div class="approval">
      <div class="approval-head"><b>${esc(a.tool)}</b>${a.reason ? `<span class="muted">${esc(a.reason)}</span>` : ""}</div>
      <pre class="approval-text">${esc(a.text)}</pre>
      <div class="actions">
        <button class="button" data-do="approve" data-id="${esc(a.id)}">Cho phép</button>
        <button class="button ghost" data-do="skip-approval" data-id="${esc(a.id)}">Bỏ qua</button>
      </div>
    </div>`).join("")}
  </section>`;
}

// ---- continue after the agent stopped (out of tokens, error, cancel, restart) -------------------

const CONTEXT_TEXT = {
  resume: "Cùng engine: nối tiếp đúng phiên cũ, agent nhớ toàn bộ chuyện trước; chỉ đổi model / effort.",
  rejoin: "Engine này từng chạy lượt này: nối tiếp phiên cũ của nó, kèm lời báo agent kia đã làm gì (plan.json, git diff).",
  new: "Engine khác: một agent mới nhận bàn giao: digest.md, tiến độ trong plan.json, code đã sửa (chưa commit) trong repo, câu trả lời của bạn và ghi chú cuối của agent trước.",
};
const OUTCOME = { ok: "xong", limit: "hết lượt / token", denied: "bị chặn lệnh", error: "lỗi", cancelled: "huỷ", running: "đang chạy", interrupted: "gián đoạn" };

function contextMode(run, engine) {
  if (engine === run.options.engine && run.sessionId) return "resume";
  return (run.sessions || {})[engine] ? "rejoin" : "new";
}

function turnsLine(run) {
  const turns = run.turns || [];
  if (turns.length < 2 && !turns.some(t => t.outcome !== "ok" && t.outcome !== "running")) return "";
  return `<div class="turns">${turns.map(t => `<span class="turn ${esc(t.outcome)}">Vòng ${t.round}: ${esc(engineLabel(t.engine))}${t.model ? " · " + esc(t.model) : ""} — ${esc(OUTCOME[t.outcome] || t.outcome)}</span>`).join("")}</div>`;
}

function continuePanel(run) {
  const r = run.resume;
  if (!r || ACTIVE.has(run.status)) return "";
  const field = `c:${run.id}`;
  const limit = r.reason === "limit";
  // Out of tokens: suggest another installed engine; otherwise the same one.
  const other = (config.engines || []).find(e => e !== run.options.engine && engineType(e) !== "mock" && ((config.engineInfo || {})[e] || {}).available !== false);
  const engine = drafts.get(field + ":engine", limit && other ? other : run.options.engine);
  const same = engine === run.options.engine;
  const title = limit ? "Agent hết lượt dùng / token" : r.reason === "denied" ? "Agent bị chặn một lệnh" : run.status === "cancelled" ? "Lượt đã bị huỷ" : run.status === "interrupted" ? "Lượt bị gián đoạn" : "Agent dừng giữa chừng";
  return `<form id="continue" class="panel attention" data-engine="${esc(engine)}"
      data-model="${esc(drafts.get(field + ":model", same ? run.options.model : ((config.engineInfo || {})[engine] || {}).model || ""))}"
      data-effort="${esc(drafts.get(field + ":effort", same ? run.options.effort : ((config.engineInfo || {})[engine] || {}).effort || ""))}">
    <h3>${esc(title)}: làm tiếp với model khác</h3>
    <p class="muted">Đã lưu: <b>${r.decided}/${r.total}</b> bug có quyết định trong plan.json; code đã sửa vẫn nằm trong repo. Bạn chọn engine / model, sửa prompt nếu muốn rồi bấm <b>Làm tiếp</b>.</p>
    <div class="row agent-row">
      <label class="field"><span class="label">Engine</span><select name="engine">${engineOptions(engine)}</select></label>
      <div class="field"><span class="label">Model <button type="button" class="linkish small" data-do="refresh-models" title="Hỏi lại CLI danh sách model">↻ tải lại</button></span>
        <select name="modelPick" aria-label="Model"></select>
        <input type="text" name="model" hidden placeholder="Tên model">
      </div>
      <label class="field"><span class="label">Effort</span><select name="effort"></select></label>
    </div>
    <small class="muted model-hint"></small>
    <p class="context-hint">${esc(CONTEXT_TEXT[contextMode(run, engine)])}</p>
    <div class="field"><span class="label">Lệnh cho agent (prompt)</span>
      ${imgField(field, `<textarea rows="3" data-draft="${esc(field)}">${esc(drafts.get(field, r.text))}</textarea>`)}</div>
    ${fullAccessToggle(drafts.get(field + ":full", Boolean(run.options.fullAccess)), false)}
    <details class="preview" ${keepOpen("preview-" + run.id)}><summary>Xem prompt đầy đủ sẽ gửi</summary>
      <pre class="prompt-preview">…</pre></details>
    <div class="actions"><button class="button" type="submit">Làm tiếp</button></div>
  </form>`;
}

function bindContinue(run) {
  const form = main.querySelector("#continue");
  if (!form) return;
  const field = `c:${run.id}`;
  const details = form.querySelector("details.preview");
  let previewTimer = null;
  const preview = () => {
    clearTimeout(previewTimer);
    if (!details.open) return;
    previewTimer = setTimeout(async () => {
      const pre = form.querySelector(".prompt-preview");
      try {
        const r = await api(`/runs/${run.id}/continue`, { method: "POST", body: { dryRun: true, engine: form.engine.value, model: currentModel(form), text: fieldText(field), images: imagesOf(field) } });
        pre.textContent = r.prompt;
      } catch (error) { pre.textContent = error.message; }
    }, 250);
  };
  const changed = () => {
    drafts.set(field + ":engine", form.engine.value);
    drafts.set(field + ":model", currentModel(form));
    drafts.set(field + ":effort", form.effort.value);
    form.querySelector(".context-hint").textContent = CONTEXT_TEXT[contextMode(run, form.engine.value)];
    preview();
  };
  setAgentFields(form, form.dataset.engine, form.dataset.model, form.dataset.effort);
  bindAgentFields(form, changed);
  form.fullAccess.addEventListener("change", () => drafts.set(field + ":full", form.fullAccess.checked));
  details.addEventListener("toggle", preview);
  form.querySelector(`textarea[data-draft="${CSS.escape(field)}"]`).addEventListener("input", preview);
  preview();
}

async function submitContinue(form, run) {
  const field = `c:${run.id}`;
  const button = form.querySelector("button[type=submit]");
  await withBusy(button, async () => {
    await api(`/runs/${run.id}/continue`, { method: "POST", body: {
      engine: form.engine.value, model: currentModel(form), effort: form.effort.value || "", text: fieldText(field), images: imagesOf(field),
      fullAccess: form.fullAccess.checked,
    } });
    drafts.clear(field);
    toast(`OK! Mình làm tiếp với ${engineLabel(form.engine.value)}${currentModel(form) ? " · " + currentModel(form) : ""}.`, "ok");
  });
}

function decisionEditor(run, bug) {
  const field = `e:${run.id}:${bug.id}`;
  return `<div class="todo">
    <div class="todo-head">${bugTitle(bug)} ${actionBadge(bug.action)}</div>
    ${imgField(field, `<textarea rows="4" data-draft="${esc(field)}" placeholder="Comment cho tester">${esc(drafts.get(field, bug.comment))}</textarea>`)}
    <div class="actions"><button class="button" data-do="apply-bug" data-bug="${esc(bug.id)}">${esc(APPLY_LABEL[bug.action] || "Chuyển trạng thái")}</button></div>
  </div>`;
}

function bugRow(run, bug) {
  const note = bug.action === "ask" || (bug.action === "needinfo" && bug.state !== "sent") ? bug.question || bug.comment : (bug.applied && bug.applied.comment) || bug.comment;
  return `<tr class="state-${esc(bug.state)}">
    <td class="id">${bugLink(bug)}</td>
    <td>${esc(bug.summary)}<div class="sub">${esc([bug.component, bug.severity, (bug.flags || []).join(", ")].filter(Boolean).join(" · "))}</div></td>
    <td>${badge("", stateOf(bug))}</td>
    <td>${actionBadge(bug.action)}</td>
    <td class="note">${esc(note)}${bug.userAnswer ? `<div class="sub">Bạn: ${esc(bug.userAnswer)}</div>` : ""}${runImages(run.id, bug.userImages)}</td>
    <td>${bugzillaCell(bug)}</td>
  </tr>`;
}

// fresh: a line that just arrived (it flickers in).
function logItem(entry, fresh = false) {
  const labels = { step: "bước", text: "agent", tool: entry.name || "tool", "tool-error": "lỗi", result: "kết quả", stderr: "stderr", raw: "raw" };
  const text = entry.kind === "result"
    ? `${entry.isError ? "Lỗi" : "Xong"}${entry.turns != null ? ` · ${entry.turns} lượt` : ""} · ${entry.costUsd != null ? "$" + entry.costUsd.toFixed(3) : fmtTokens(entry.tokens) + " token"}${entry.isError && entry.text ? " · " + entry.text : ""}`
    : entry.text;
  return `<li class="${esc(entry.kind)}${fresh ? " new" : ""}"><span class="kind">${esc(labels[entry.kind] || entry.kind)}</span><span class="text">${esc(text)}</span></li>`;
}

// While a run is active its page offers the mini game; a round under way keeps it there.
const gamePanel = () => `<section class="panel game-panel">
    <div class="panel-head"><h3>Đập bug giải khuây</h3><span class="muted">Mình sửa bug thật, bạn đập bug chơi cho đỡ sốt ruột nhé.</span></div>
    <div id="game-slot"></div>
  </section>`;

function renderRun(run) {
  current = run;
  // A bug's edit (comment, images) is kept until the bug is on Bugzilla: a failed update loses nothing.
  for (const bug of run.bugs) if (bug.state === "applied" || bug.state === "newer") drafts.clear(`e:${run.id}:${bug.id}`);
  const active = ACTIVE.has(run.status);
  const manual = run.options.autoApply === false;
  const questions = run.status === "waiting" ? run.bugs.filter(b => b.state === "question") : [];
  const pending = active ? [] : run.bugs.filter(b => b.state === "pending");
  const unsent = run.bugs.filter(b => b.state === "needinfo");
  // Left out by the fetch script, or left to the run that was fixing them when this one started.
  const elsewhere = (run.skipped || []).filter(s => s.runId);
  const skipped = (run.skipped || []).filter(s => !s.runId);
  const counts = run.bugs.reduce((acc, b) => { acc[b.action || ""] = (acc[b.action || ""] || 0) + 1; return acc; }, {});
  const meta = [fmtTime(run.createdAt), engineLabel(run.options.engine), run.options.model, usage(run), fmtSize(run.size),
    run.compactedAt ? "đã giải phóng" : "", manual ? "không tự chuyển trạng thái" : "", run.options.testerVoice === false ? "comment chỉ có nội dung" : "",
    run.options.fullAccess ? "toàn quyền" : ""].filter(Boolean).join(" · ");
  paint(`
    <nav class="crumbs"><a href="#/">Tổng quan</a> › ${run.project ? `<a href="#/project/${esc(run.key)}">${esc(run.project.name)}</a>` : "<span>Chưa rõ dự án</span>"} › <span>Lượt ${esc(fmtTime(run.createdAt))}</span></nav>
    <div class="page-head">
      <div><h1>${esc(shortLink(run.link))}</h1><div class="muted">${esc(meta)}</div>
        ${run.request || (run.images && run.images.length) ? `<div class="request"><span class="muted">Dặn dò thêm:</span> ${esc(run.request)}${runImages(run.id, run.images)}</div>` : ""}</div>
      <div class="actions">
        ${statusBadge(run.status)}
        ${active ? `<button class="button danger" data-do="cancel" ${run.status === "applying" ? `disabled title="Đang cập nhật Bugzilla, việc này không dừng giữa chừng được"` : ""}>Huỷ</button>` : `
          <button class="button ghost" data-do="rerun">Chạy lại</button>
          ${!run.compactedAt && run.media > 0 ? `<button class="button ghost" data-do="compact" title="Xoá ảnh/video tải về và log chi tiết; giữ quyết định, comment, tóm tắt">Giải phóng ${esc(fmtSize(run.media))}</button>` : ""}
          <button class="button ghost danger-text" data-do="delete">Xoá lượt</button>`}
      </div>
    </div>
    ${runHero(run, run.status === "waiting" ? questions.length : pending.length)}
    ${turnsLine(run)}
    ${approvalsPanel(run)}
    ${active || gamePlaying() ? gamePanel() : ""}
    ${run.error ? `<div class="panel error-box">${esc(run.error)}</div>` : ""}
    ${continuePanel(run)}
    ${questions.length ? `
      <form id="answers" class="panel attention">
        <h3>Cần bạn trả lời (${questions.length})</h3>
        ${questions.map(b => questionCard(run, b)).join("")}
        <div class="actions"><button class="button" type="submit">Gửi &amp; sửa tiếp</button></div>
      </form>` : ""}
    ${pending.length ? `
      <section class="panel attention">
        <div class="panel-head"><h3>Chờ chuyển trạng thái trên Bugzilla (${pending.length})</h3>
          <button class="button" data-do="apply-all">Chuyển tất cả (${pending.length})</button></div>
        <p class="muted">${manual
          ? "Lượt này không tự chuyển trạng thái. Bạn xem lại comment (sửa hoặc dán ảnh nếu cần), rồi bấm chuyển từng bug hoặc tất cả khi muốn."
          : "Chưa cập nhật được các bug này lên Bugzilla (xem nhật ký bên dưới): bạn bấm để thử lại."}</p>
        ${pending.map(b => decisionEditor(run, b)).join("")}
      </section>` : ""}
    ${needinfoPanel(unsent, run.key, run.id)}
    ${run.summary ? `<section class="panel"><h3>Tóm tắt của trợ lý</h3><div class="summary">${esc(run.summary)}</div></section>` : ""}
    <section class="panel">
      <h3>Bug (${run.bugs.length})${Object.keys(counts).length ? " · " + Object.entries(counts).map(([a, n]) => `${esc(ACTION[a] ?? a)}: ${n}`).join(" · ") : ""}</h3>
      ${run.bugs.length ? `<div class="table-wrap"><table><thead><tr><th>Bug</th><th>Tiêu đề</th><th>Trước</th><th>Quyết định</th><th>Comment / câu hỏi</th><th>Bugzilla</th></tr></thead>
        <tbody>${run.bugs.map(b => bugRow(run, b)).join("")}</tbody></table></div>` : `<div class="empty">${active ? "Đang tải…" : "Không có bug nào cần xử lý."}</div>`}
      ${elsewhere.length ? `<p class="muted">Để lượt khác sửa (lượt ấy đang làm khi lượt này bắt đầu): ${elsewhere.map(s => `#${esc(s.id)} (<a href="#/run/${esc(s.runId)}">lượt ${esc(fmtTime(s.runAt))}</a>)`).join(" · ")}</p>` : ""}
      ${skipped.length ? `<details ${keepOpen("skipped-" + run.id)}><summary>Bỏ qua ${skipped.length} bug (đã đóng, NeedInfo chưa trả lời hoặc của người khác)</summary>
        <div class="muted">${skipped.map(s => `#${esc(s.id)} ${esc(s.reason)}`).join(" · ")}</div></details>` : ""}
    </section>
    <section class="panel">
      <h3>Nhật ký${run.compactedAt ? ` <span class="muted small">(đã giải phóng: chỉ còn các bước chính)</span>` : ""}</h3>
      <ul id="log" class="log ${active ? "live" : ""}">${(run.log || []).map(e => logItem(e)).join("")}</ul>
    </section>`);
  mountGame(main.querySelector("#game-slot")); // right after paint: a round in progress does not notice
  const logEl = main.querySelector("#log");
  logEl.scrollTop = logEl.scrollHeight;
  bindContinue(run);
}

function openRun(id) {
  main.innerHTML = loading();
  if (!document.hidden) watchRun(id); // else when the page shows (resumeLive)
}

// The run's live stream: its state first, then every change and log line.
function watchRun(id) {
  source = new EventSource(`/api/runs/${encodeURIComponent(id)}/events`);
  let lastStatus = null; // status seen on this page: a change while watching gets a reaction
  let lastAsks = 0; // permission requests seen: a new one gets a toast
  source.addEventListener("state", event => {
    const run = JSON.parse(event.data);
    if (view.name !== "run" || view.id !== run.id) return;
    if (ACTIVE.has(lastStatus) && run.status !== lastStatus) {
      if (run.status === "done") celebrate();
      else if (run.status === "waiting") toast(cap(`${hey()}cần bạn trả lời vài bug.`));
      else if (run.status === "review") toast(cap(`${hey()}bạn duyệt rồi cho chuyển trạng thái nhé.`));
    }
    const asks = run.approvals || [];
    if (lastStatus !== null && asks.length > lastAsks) toast(cap(`${hey()}agent xin phép ${asks.at(-1).tool}: bạn bấm Cho phép hoặc Bỏ qua ở đầu trang nhé.`));
    lastAsks = asks.length;
    lastStatus = run.status;
    current = run;
    if (view.key !== run.key) { view.key = run.key; renderSidebar(); }
    guarded(() => renderRun(current));
  });
  source.addEventListener("log", event => {
    const entry = JSON.parse(event.data);
    if (!current) return;
    current.log.push(entry);
    const logEl = main.querySelector("#log");
    if (!logEl) return;
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    logEl.insertAdjacentHTML("beforeend", logItem(entry, true));
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
  });
  source.addEventListener("deleted", event => {
    const { key } = JSON.parse(event.data);
    if (view.name === "run" && view.id === id) location.hash = key ? `#/project/${key}` : "#/";
  });
  // EventSource retries by itself (server restarts); a run that is gone stops it.
  source.onerror = async () => {
    if (current) return;
    try { await api(`/runs/${encodeURIComponent(id)}`); } catch (error) {
      if (view.name !== "run" || view.id !== id) return;
      if (source) { source.close(); source = null; }
      main.innerHTML = `<div class="panel error-box">${esc(error.message)} <a href="#/">Về tổng quan</a></div>`;
    }
  };
}

function collectAnswers(run) {
  const answers = {};
  for (const bug of run.bugs.filter(b => b.state === "question")) {
    const base = `q:${run.id}:${bug.id}`;
    answers[bug.id] = {
      mode: drafts.get(base + ":mode", "answer"),
      text: fieldText(base + ":text"), images: imagesOf(base + ":text"),
      comment: fieldText(base + ":comment", (bug.hold && bug.hold.comment) || bug.comment), commentImages: imagesOf(base + ":comment"),
    };
  }
  return answers;
}

// ---- actions ------------------------------------------------------------------------------------

async function perform(action, el) {
  const run = view.name === "run" ? current : null;
  const d = el.dataset;
  switch (action) {
    case "rerun": {
      const options = { ...run.options };
      delete options.fullAccess; // Toàn quyền is chosen again for each run
      return navigateNew({ link: run.link, project: projectInput(run.project), request: run.request, ...options });
    }
    case "approve":
    case "skip-approval": {
      const buttons = [...el.closest(".approval").querySelectorAll("button")];
      buttons.forEach(b => { b.disabled = true; });
      return withBusy(el, async () => {
        try {
          await api(`/runs/${run.id}/approvals`, { method: "POST", body: { id: d.id, allow: action === "approve" } });
        } catch (error) {
          buttons.forEach(b => { b.disabled = false; });
          throw error;
        }
      });
    }
    case "new-run":
      return navigateNew({ project: projectInput(projectData) });
    case "rerun-last":
      return navigateNew({ link: projectData.runs[0].link, project: projectInput(projectData) });
    case "cancel":
      return withBusy(el, () => api(`/runs/${run.id}/cancel`, { method: "POST" }));
    case "compact":
    case "compact-run": {
      const id = d.run || run.id;
      if (!confirm("Giải phóng lượt này? Ảnh/video tải từ Bugzilla và log chi tiết sẽ bị xoá.\nQuyết định, comment, tóm tắt và bug NeedInfo đang giữ vẫn còn. Nếu lượt đang chờ bạn trả lời, agent sẽ không xem lại được các ảnh đính kèm.")) return;
      return withBusy(el, async () => {
        const r = await api(`/runs/${id}/compact`, { method: "POST" });
        toast(`Đã giải phóng ${fmtSize(r.freed)}.`, "ok");
        if (view.name === "project") await loadProject(view.key, true);
      });
    }
    case "delete":
    case "delete-run": {
      const id = d.run || run.id;
      if (!confirm("Xoá hẳn lượt này (log, quyết định, ảnh)?\nBug NeedInfo đang giữ của dự án vẫn còn. Code đã sửa trong repo không bị ảnh hưởng.")) return;
      return withBusy(el, async () => {
        await api(`/runs/${id}`, { method: "DELETE" });
        toast("Đã xoá lượt.", "ok");
        if (run && run.id === id) location.hash = run.key ? `#/project/${run.key}` : "#/";
        else if (view.name === "project") await loadProject(view.key, true);
      });
    }
    case "apply-all": {
      const edits = {};
      for (const bug of run.bugs.filter(b => b.state === "pending")) {
        const field = `e:${run.id}:${bug.id}`;
        edits[bug.id] = { comment: fieldText(field, bug.comment), images: imagesOf(field) };
      }
      return withBusy(el, () => api(`/runs/${run.id}/apply`, { method: "POST", body: { edits } }), true);
    }
    case "apply-bug": {
      const bug = run.bugs.find(b => b.id === d.bug);
      const field = `e:${run.id}:${d.bug}`;
      return withBusy(el, async () => {
        const r = await api(`/runs/${run.id}/bugs/${d.bug}/apply`, { method: "POST", body: { comment: fieldText(field, bug && bug.comment), images: imagesOf(field) } });
        drafts.clear(field);
        toast(`#${d.bug}: ${r.after || r.result}`, "ok");
      }, true);
    }
    case "send-needinfo": {
      const field = `h:${d.key}:${d.bug}`;
      const comment = fieldText(field);
      if (!comment) return toast("Cần nội dung comment gửi tester.", "error");
      return withBusy(el, async () => {
        const r = await api(`/projects/${d.key}/bugs/${d.bug}/needinfo`, { method: "POST", body: { comment, images: imagesOf(field), runId: d.run || undefined } });
        drafts.clear(field);
        toast(`#${d.bug}: đã gửi NeedInfo (${r.after || r.result}).`, "ok");
        if (view.name === "project") await loadProject(view.key, true);
      }, true);
    }
    case "release":
      if (!confirm(`Bỏ giữ bug #${d.bug}? Lượt sau của dự án, mình sẽ xử lý lại bug này (kể cả khi chưa có thông tin mới).`)) return;
      return withBusy(el, async () => {
        await api(`/projects/${d.key}/bugs/${d.bug}/release`, { method: "POST" });
        toast(`#${d.bug}: OK, lượt sau mình sẽ xử lý lại.`, "ok");
        if (view.name === "project") await loadProject(view.key, true);
      });
    case "cleanup": {
      const key = d.key || null;
      let olderThanDays = 0;
      if (d.mode === "delete") {
        const answer = prompt("Xoá hẳn các lượt (không đang chạy) cũ hơn bao nhiêu ngày?\nLog và quyết định của các lượt đó sẽ mất; bug NeedInfo đang giữ vẫn còn.", "30");
        if (answer === null) return;
        olderThanDays = Number(answer);
        if (!Number.isFinite(olderThanDays) || olderThanDays < 0) return toast("Số ngày không hợp lệ.", "error");
      } else if (!confirm("Giải phóng các lượt đã xong? Ảnh/video tải từ Bugzilla và log chi tiết sẽ bị xoá.\nQuyết định, comment và tóm tắt vẫn giữ.")) {
        return;
      }
      return withBusy(el, async () => {
        const r = await api(key ? `/projects/${key}/cleanup` : "/cleanup", { method: "POST", body: { mode: d.mode, olderThanDays } });
        toast(r.count ? `${d.mode === "delete" ? "Đã xoá" : "Đã giải phóng"} ${r.count} lượt (${fmtSize(r.freed)}).` : "Không có lượt nào phù hợp.", "ok");
        await refreshAll();
      });
    }
    case "refresh-models": {
      const form = el.closest("form");
      const engine = form.engine.value;
      return withBusy(el, async () => {
        const list = await loadModels(engine, true);
        if (form.isConnected) setAgentFields(form, engine, currentModel(form), form.effort.value);
        toast(list.error ? `Không lấy được danh sách model: ${list.error}` : `${engineLabel(engine)}: ${list.models.length} model.`, list.error ? "error" : "ok");
      });
    }
    case "logout":
      return logout(el);
    case "pick-root":
      return withBusy(el, async () => {
        const folder = await pickFolder("roots");
        if (folder) await saveRoots([...config.projectRoots, folder]);
      });
    case "add-root": {
      const input = main.querySelector("input[name=root]");
      if (!input.value.trim()) return toast("Bạn dán đường dẫn thư mục vào ô trước nhé.", "error");
      return withBusy(el, () => saveRoots([...config.projectRoots, input.value.trim()]));
    }
    case "remove-root":
      return withBusy(el, () => saveRoots(config.projectRoots.filter(r => r !== d.root)));
    case "pick-project":
      return withBusy(el, async () => {
        const folder = await pickFolder("project");
        if (folder && el.isConnected) el.closest("form").project.value = folder;
      });
    case "filter":
      projectFilter = d.filter;
      if (projectData) {
        main.querySelector("#project-bugs").innerHTML = projectBugRows(projectData);
        main.querySelectorAll("[data-do=filter]").forEach(b => b.classList.toggle("on", b.dataset.filter === projectFilter));
      }
      return undefined;
    default:
      return undefined;
  }
}

main.addEventListener("click", event => {
  const pick = event.target.closest("[data-pick]");
  if (pick) { pick.closest(".imgfield").querySelector("input[data-file]").click(); return; }
  const remove = event.target.closest("[data-remove]");
  if (remove) {
    const field = remove.closest(".imgfield").dataset.field;
    drafts.set(field + ":images", imagesOf(field).filter(n => n !== remove.dataset.remove));
    renderThumbs(field);
    return;
  }
  const el = event.target.closest("[data-do]");
  if (!el || el.disabled) return;
  event.preventDefault();
  perform(el.dataset.do, el);
});

main.addEventListener("submit", event => {
  event.preventDefault();
  if (event.target.id === "login") submitLogin(event.target);
  if (event.target.id === "new-run") submitNewRun(event.target);
  if (event.target.id === "continue" && current) submitContinue(event.target, current);
  if (event.target.id === "answers" && current) {
    const button = event.target.querySelector("button[type=submit]");
    const run = current;
    withBusy(button, async () => {
      await api(`/runs/${run.id}/answers`, { method: "POST", body: { answers: collectAnswers(run) } });
      drafts.clear(`q:${run.id}`);
    }, true);
  }
});

// ---- routing & live updates -------------------------------------------------------------------

function route() {
  if (source) { source.close(); source = null; }
  deferred = null;
  current = null;
  entering = true;
  const hash = location.hash || "#/";
  let m;
  if (!account) {
    view = { name: "login" };
    renderLogin();
  } else if ((m = hash.match(/^#\/run\/(.+)$/))) {
    const id = safeDecode(m[1]);
    view = { name: "run", id, key: (overview && [...overview.projects].find(p => p.recent.some(r => r.id === id)) || {}).key };
    openRun(view.id);
  } else if ((m = hash.match(/^#\/project\/([0-9a-f]{12})$/))) {
    view = { name: "project", key: m[1] };
    if (projectData && projectData.key === m[1]) renderProject(projectData); else main.innerHTML = loading();
    loadProject(m[1]);
  } else if (hash === "#/settings") {
    view = { name: "settings" };
    main.innerHTML = loading();
    api("/settings").then(data => { if (view.name === "settings") renderSettings(data); })
      .catch(error => { if (view.name === "settings") main.innerHTML = `<div class="panel error-box">${esc(error.message)}</div>`; });
  } else if (hash.startsWith("#/new")) {
    view = { name: "new" };
    renderNew(pendingPrefill || {});
    pendingPrefill = null;
  } else {
    view = { name: "home" };
    if (overview) renderHome(); else main.innerHTML = loading();
  }
  renderSidebar();
  window.scrollTo(0, 0);
}

let refreshTimer = null;
const scheduleRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshAll, 200); };

// "Something changed" from the server, for the sidebar, the overview and the game note.
let events = null;
function listen() {
  events = new EventSource("/api/events");
  let connected = false;
  events.addEventListener("change", scheduleRefresh);
  events.addEventListener("hello", () => { if (connected) scheduleRefresh(); connected = true; }); // reconnected after a restart
}

// A browser opens at most six connections to this server, and each page holds two event streams. A
// page that is hidden (another tab, minimised) or kept in the back/forward cache lets them go, so the
// visible page's requests (Cho phép, say) never queue behind them; they come back when it shows again.
let started = false;
function pauseLive() {
  if (source) { source.close(); source = null; }
  if (events) { events.close(); events = null; }
}
function resumeLive() {
  if (!started || document.hidden) return;
  if (!events) { listen(); scheduleRefresh(); }
  if (!source && view.name === "run") watchRun(view.id);
}
document.addEventListener("visibilitychange", () => (document.hidden ? pauseLive() : resumeLive()));
window.addEventListener("pagehide", pauseLive);
window.addEventListener("pageshow", event => { if (event.persisted) resumeLive(); });

// The game window's last line: what the runs are doing while the user plays.
function gameNote(o) {
  const running = o.projects.filter(p => p.active).length;
  const asking = o.projects.filter(p => p.waiting || p.pendingApply);
  const count = asking.reduce((n, p) => n + (p.waiting || 0) + (p.pendingApply || 0), 0);
  // The agent waiting for a permission comes first: its run cannot go on until the user answers.
  const asks = o.projects.reduce((n, p) => n + (p.approvals || 0), 0);
  const askRun = asks ? o.projects.flatMap(p => p.recent).find(r => r.approvals) : null;
  const parts = [asks ? `agent chờ bạn cho phép ${asks} việc` : "", running ? `mình đang sửa bug ở ${running} dự án` : "",
    count ? `${count} bug chờ bạn quyết định` : ""].filter(Boolean);
  if (!parts.length) return {};
  const href = askRun ? `#/run/${askRun.id}` : count ? `#/project/${asking[0].key}` : "";
  return { text: `${cap(parts.join(" · "))}.`, href, label: "Xem ngay" };
}

async function refreshAll() {
  try { overview = await api("/overview"); } catch { return; }
  setGameNote(gameNote(overview));
  renderSidebar();
  if (view.name === "home") guarded(renderHome);
  else if (view.name === "project") await loadProject(view.key, true);
}

// Light / dark: follows the system until the user picks one (kept in localStorage; index.html applies
// it before the first paint).
const themeButton = document.getElementById("theme");
const isDark = () => (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
const syncThemeButton = () => { themeButton.textContent = isDark() ? "☀" : "☾"; };
themeButton.addEventListener("click", () => {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("bf-theme", next); } catch { /* private mode */ }
  syncThemeButton();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncThemeButton);
syncThemeButton();
document.getElementById("logo").innerHTML = robotHead();
const gameButton = document.getElementById("game-btn");
gameButton.querySelector(".game-ico").innerHTML = bug();
gameButton.addEventListener("click", () => openGame(gameButton));

(async function start() {
  main.innerHTML = loading("Trợ lý đang khởi động…");
  try {
    [config, localProjects, overview] = await Promise.all([api("/config"), api("/projects"), api("/overview")]);
  } catch (error) {
    main.innerHTML = `<div class="panel error-box">Không kết nối được server: ${esc(error.message)}</div>`;
    return;
  }
  setGameNote(gameNote(overview));
  account = config.account;
  renderAccount();
  if (!document.hidden) listen();
  started = true;
  window.addEventListener("hashchange", route);
  route();
})();
