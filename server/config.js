// Settings: built-in defaults, overridden by ./config.json (git-ignored) and a few env vars.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPython } from "./command.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();

export function expandHome(p) {
  if (typeof p !== "string") return p;
  if (p === "~") return HOME;
  return /^~[\\/]/.test(p) ? path.join(HOME, p.slice(2)) : p;
}

// Tools the agent may use without asking; anything else goes through the permission mode
// (in "auto" mode Claude Code's classifier decides, in "acceptEdits" it is denied). Antigravity gets
// the Bash(...) entries as allow rules: in auto mode they skip agy's review, and in accept-edits or
// default mode (an account without auto) a headless agy ends its turn at the first command of a
// chain (cmd && echo -- && cmd | sort) that no rule covers: hence the harmless shell glue below.
export const DEFAULT_ALLOWED_TOOLS = [
  "Read", "Edit", "Write", "Glob", "Grep", "Skill",
  "Bash(python3:*)", "Bash(python:*)", "Bash(py:*)", "Bash(node:*)", "Bash(bun:*)", "Bash(npm test:*)", "Bash(npx:*)",
  "Bash(rg:*)", "Bash(grep:*)", "Bash(find:*)", "Bash(ls:*)", "Bash(cat:*)", "Bash(head:*)",
  "Bash(tail:*)", "Bash(wc:*)", "Bash(sed -n:*)", "Bash(ffmpeg:*)", "Bash(ffprobe:*)",
  "Bash(cd:*)", "Bash(pwd:*)", "Bash(echo:*)", "Bash(printf:*)", "Bash(true:*)", "Bash(sort:*)",
  "Bash(uniq:*)", "Bash(cut:*)", "Bash(tr:*)", "Bash(awk:*)", "Bash(diff:*)", "Bash(jq:*)",
  "Bash(stat:*)", "Bash(file:*)", "Bash(du:*)", "Bash(which:*)", "Bash(basename:*)", "Bash(dirname:*)",
  "Bash(mkdir:*)", "Bash(export:*)",
  "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
  "Bash(git ls-files:*)", "Bash(git blame:*)", "Bash(git rev-parse:*)",
];

// First existing path, else the bare name (looked up on PATH).
const firstExisting = (paths, fallback) => paths.find(p => fs.existsSync(p)) || fallback;

function defaults() {
  const localClaude = path.join(HOME, ".local/bin/claude");
  return {
    host: "127.0.0.1",
    port: 4870,
    // The company's Bugzilla: the login page signs in here and asks only for a login and a password.
    bugzillaUrl: "http://bugzilla.hayhay.one:8888",
    dataDir: path.join(ROOT, "data"),
    // Folders holding the game repos: each git folder one level down (and the folder itself, if it is
    // one) is offered as a project. The settings page edits this list.
    projectRoots: [],
    // The skill ships with this repo; point elsewhere only to try another copy of it.
    skillDir: path.join(ROOT, "skill", "bugzilla-bugfix"),
    kitConfig: path.join(HOME, ".config/bugzilla-kit/config.json"),
    // Python 3: a command, or a list for a command with arguments. Default: python3; on Windows the py
    // launcher (["py", "-3"]) when there is one, else python.
    python: defaultPython(),
    engine: "claude",
    autoApply: true,
    // Comments for testers get a greeting and thanks (server/voice.js): the new-run form's default, each
    // run chooses; false = the agent's text as it is.
    testerVoice: true,
    // "Toàn quyền", the new-run form's default (each run chooses): the agents run every command without
    // asking or a sandbox (engines.js). false = Claude asks on the run page, Codex keeps its sandbox, agy
    // goes on past what it refuses (README, "Quyền của agent").
    fullAccess: true,
    // What comments call each reporter, by Bugzilla login or the part before "@": { "tester01": "Lan" }.
    // Without an entry, the given name in their Bugzilla real name is used, or just "bạn".
    testerNames: {},
    // Disk: finished runs lose their downloaded attachments and full log after compactAfterDays
    // (decisions and comments stay); deleteAfterDays > 0 also deletes old runs; pasted images
    // not used by any run expire after uploadsAfterDays. 0 turns a rule off.
    cleanup: { compactAfterDays: 7, deleteAfterDays: 0, uploadsAfterDays: 7 },
    engines: {
      claude: {
        bin: firstExisting([localClaude, localClaude + ".exe"], "claude"),
        model: "",
        effort: "",
        // auto: Claude's classifier lets safe actions through by itself; what it leaves to a person
        // comes to the run page (Cho phép / Bỏ qua). "acceptEdits" or "manual": every command outside
        // allowedTools comes there. A run with "Toàn quyền" skips all of it.
        permissionMode: "auto",
        // false: nothing waits for you; what would need a person is refused and the agent goes on.
        ask: true,
        allowedTools: DEFAULT_ALLOWED_TOOLS,
        // Your own rules, added to allowedTools (setting allowedTools replaces the whole list):
        // e.g. ["Bash(npm run build:*)"].
        allow: [],
        maxBudgetUsd: null,
      },
      // Codex CLI (`codex exec --json`). sandbox: read-only | workspace-write | danger-full-access.
      // workspace-write lets it edit the repo and the run's work dir, with no network.
      codex: {
        bin: firstExisting([
          path.join(HOME, ".local/bin/codex"), path.join(HOME, ".local/bin/codex.exe"), "/opt/homebrew/bin/codex", "/usr/local/bin/codex",
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        ], "codex"),
        model: "",
        effort: "",
        sandbox: "workspace-write",
      },
      // Antigravity CLI (`agy -p`). mode: auto | accept-edits | plan. auto (agy's own default, sent as
      // the agentMode setting): agy approves edits and safe commands itself, a separate agent first
      // reviews commands that would leave its terminal sandbox, and whatever still needs approval is
      // refused (a headless run cannot ask), which ends the turn. An account Google has not given auto
      // runs agy's default mode instead (the run log says so): the repo and the work dir stay writable
      // (write_file rules) and only allow-listed commands run, as in accept-edits.
      // Allow rules, which skip the review: the Bash(...) entries of allowedTools, as command(...),
      // plus `allow` (agy rules such as "command(npm run build)", added to those).
      antigravity: {
        bin: firstExisting([".gemini/bin/agy", ".local/bin/agy"].flatMap(p => [path.join(HOME, p), path.join(HOME, p + ".exe")]), "agy"),
        model: "",
        effort: "",
        mode: "auto",
        allowedTools: DEFAULT_ALLOWED_TOOLS,
        dangerouslySkipPermissions: false,
        // A command agy refuses ends its turn: the run goes on by itself in the same session, told to
        // leave that command out, up to this many times per round; then it stops for you. 0 = stop at once.
        autoSkip: 3,
      },
      // Offline stand-in that edits plan.json like an agent would; for trying the UI and for tests.
      mock: { bin: process.execPath, script: path.join(ROOT, "tools/mock-agent.js"), autoSkip: 3 },
    },
  };
}

// The user's settings file: config.json next to the code (git-ignored). The settings page writes it too.
const readSettings = file => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});

export function loadConfig(overrides = {}) {
  const cfg = defaults();
  const file = overrides.settingsFile || path.join(ROOT, "config.json");
  const user = readSettings(file);
  for (const source of [user, overrides]) {
    for (const [key, value] of Object.entries(source)) {
      if (key === "engines" && value && typeof value === "object") {
        for (const [name, engine] of Object.entries(value)) cfg.engines[name] = { ...(cfg.engines[name] || {}), ...engine };
      } else if (key === "cleanup" && value && typeof value === "object") {
        cfg.cleanup = { ...cfg.cleanup, ...value };
      } else if (value !== undefined) {
        cfg[key] = value;
      }
    }
  }
  if (process.env.PORT && !overrides.port) cfg.port = Number(process.env.PORT);
  if (process.env.HOST && !overrides.host) cfg.host = process.env.HOST;
  for (const key of ["dataDir", "skillDir", "kitConfig"]) cfg[key] = expandHome(cfg[key]);
  cfg.projectRoots = (cfg.projectRoots || []).map(expandHome);
  for (const engine of Object.values(cfg.engines)) {
    if (engine.bin) engine.bin = expandHome(engine.bin);
    if (engine.script) engine.script = expandHome(engine.script);
  }
  cfg.settingsFile = file;
  return cfg;
}

// Writes the given keys into the settings file, keeping everything else the user put there.
export function saveSettings(cfg, changes) {
  const next = { ...readSettings(cfg.settingsFile), ...changes };
  const tmp = `${cfg.settingsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, cfg.settingsFile);
}
