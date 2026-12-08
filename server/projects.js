// Local game repos: the configured roots that are git folders and the git folders one level under
// them, plus repos already mapped to a Bugzilla product in the kit config.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expandHome } from "./config.js";

export function branchOf(dir) {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : "";
}

const isDir = dir => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

export function listProjects(cfg, productMap = {}) {
  const found = new Map();
  for (const root of cfg.projectRoots) {
    if (fs.existsSync(path.join(root, ".git"))) found.set(root, { name: path.basename(root), path: root, products: [] });
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = path.join(root, entry.name);
      if (fs.existsSync(path.join(dir, ".git"))) found.set(dir, { name: entry.name, path: dir, products: [] });
    }
  }
  for (const [product, info] of Object.entries(productMap)) {
    const dir = info && info.repo;
    if (!dir || !fs.existsSync(dir)) continue;
    if (!found.has(dir)) found.set(dir, { name: path.basename(dir), path: dir, products: [] });
    found.get(dir).products.push(product);
  }
  return [...found.values()]
    .map(p => ({ ...p, branch: branchOf(p.path) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// A typed project: a path, a folder name under a root, or empty (then the product map decides).
// A path is kept the way runs compare them (path.resolve: no trailing slash, no "..").
export function resolveProject(input, projects) {
  const text = String(input || "").trim();
  if (!text) return null;
  const asPath = expandHome(text);
  if (path.isAbsolute(asPath)) {
    const dir = path.resolve(asPath);
    return isDir(dir) ? { name: path.basename(dir), path: dir } : null;
  }
  const lower = text.toLowerCase();
  const hit = projects.find(p => p.name.toLowerCase() === lower)
    || projects.find(p => p.products.some(product => product.toLowerCase() === lower));
  return hit ? { name: hit.name, path: hit.path } : null;
}
