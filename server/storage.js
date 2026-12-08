// Disk housekeeping: folder sizes, freeing a run's downloaded media, and the images pasted in the UI.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { HttpError } from "./errors.js";

const DAY = 86400000;
const TYPES = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
// Uploads are named by content hash, so a name is also a safe file name.
export const IMAGE_NAME = /^[0-9a-f]{16}\.(png|jpg|gif|webp)$/;
export const imageType = name => TYPES[String(name).split(".").pop()] || "application/octet-stream";

export function dirSize(target) {
  let total = 0;
  let entries = [];
  try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const p = path.join(target, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else { try { total += fs.lstatSync(p).size; } catch { /* removed meanwhile */ } }
  }
  return total;
}

// Per-bug folders of a work dir (bug.md, downloaded attachments, video contact sheets).
const mediaDirs = workDir => {
  try {
    return fs.readdirSync(workDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^\d+$/.test(e.name)).map(e => path.join(workDir, e.name));
  } catch { return []; }
};

// The CLI logs agy wrote for the run's turns (engines.js, work/agy-<time>.log).
const agentLogs = workDir => {
  try { return fs.readdirSync(workDir).filter(name => /^agy-\d+\.log$/.test(name)).map(name => path.join(workDir, name)); }
  catch { return []; }
};
const fileSize = file => { try { return fs.statSync(file).size; } catch { return 0; } };

// What freeing a run would remove: the per-bug media folders, agy's CLI logs and the full event log.
export function freeableSize(runDir) {
  const work = path.join(runDir, "work");
  return mediaDirs(work).reduce((n, d) => n + dirSize(d), 0)
    + agentLogs(work).reduce((n, f) => n + fileSize(f), 0)
    + fileSize(path.join(runDir, "events.jsonl"));
}

// Frees a run folder. run.json, plan.json, bugs.json, digest.md, the applied-*.json logs and the
// user's images stay, so decisions, comments, summaries and NeedInfo holds survive.
export function compactRunDir(runDir) {
  const work = path.join(runDir, "work");
  for (const dir of mediaDirs(work)) fs.rmSync(dir, { recursive: true, force: true });
  for (const file of agentLogs(work)) fs.rmSync(file, { force: true });
  fs.rmSync(path.join(runDir, "events.jsonl"), { force: true });
}

// A pasted image as the uploads keep it: named by the hash of its content, with the type it sniffs as.
// Copies in a work dir, which the agent can write too, are checked with it before they go anywhere.
export function isStoredImage(file) {
  const name = path.basename(String(file));
  if (!IMAGE_NAME.test(name)) return false;
  let buf;
  try { buf = fs.readFileSync(file); } catch { return false; }
  const [hash, ext] = name.split(".");
  return sniffImage(buf) === ext && crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16) === hash;
}

// Image type from the first bytes: the browser's Content-Type is not trusted.
export function sniffImage(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG") return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 6 && buf.toString("latin1", 0, 4) === "GIF8") return "gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

// Images pasted into the UI wait in data/uploads/ until a run or a Bugzilla update uses them;
// runs copy what they use into their own work/images/, so old uploads can simply expire.
export function createUploads(dataDir) {
  const dir = path.join(dataDir, "uploads");
  const fileOf = name => (IMAGE_NAME.test(String(name)) ? path.join(dir, String(name)) : null);
  return {
    dir,
    save(buf) {
      const ext = sniffImage(buf);
      if (!ext) throw new HttpError(415, "Chỉ nhận ảnh PNG, JPEG, GIF hoặc WebP.");
      const name = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16) + "." + ext;
      const file = path.join(dir, name);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(file)) { const now = new Date(); fs.utimesSync(file, now, now); }
      else fs.writeFileSync(file, buf);
      return { name, url: "/api/uploads/" + name, size: buf.length };
    },
    // Absolute paths of uploaded images, in order, without duplicates.
    resolve(names) {
      const list = Array.isArray(names) ? [...new Set(names.map(String))] : [];
      return list.map(name => {
        const file = fileOf(name);
        if (!file || !fs.existsSync(file)) throw new HttpError(400, `Ảnh ${name} không còn trên máy: bạn dán lại ảnh nhé.`);
        return file;
      });
    },
    open(name) {
      const file = fileOf(name);
      return file && fs.existsSync(file) ? { path: file, type: imageType(name) } : null;
    },
    size: () => dirSize(dir),
    gc(days) {
      if (!(days > 0) || !fs.existsSync(dir)) return 0;
      const cutoff = Date.now() - days * DAY;
      let freed = 0;
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        try {
          const st = fs.statSync(file);
          if (st.mtimeMs < cutoff) { fs.rmSync(file, { force: true }); freed += st.size; }
        } catch { /* removed meanwhile */ }
      }
      return freed;
    },
  };
}
