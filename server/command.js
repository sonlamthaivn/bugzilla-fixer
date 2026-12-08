// Running the agent CLIs and Python the same way on macOS, Linux and Windows.
// Windows: a command is looked up with PATHEXT (npm puts `claude`, `claude.cmd` and `claude.ps1` side
// by side; only the .cmd runs). npm's .cmd shims are read and their node script (or exe) is run
// directly, without cmd.exe, so prompts and paths pass unchanged. Any other .cmd/.bat goes through
// cmd.exe with its quoting, escaped twice, one-line arguments only. A process is stopped with its children.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

// Windows app execution aliases (python.exe of the Microsoft Store, in WindowsApps) can be run but
// not opened, so stat may fail on them where lstat sees the link; spawn only asks for a non-folder.
const isFile = file => {
  try { return fs.statSync(file).isFile(); } catch {}
  if (process.platform !== "win32") return false;
  try { return !fs.lstatSync(file).isDirectory(); } catch { return false; }
};

// The file a command runs: the path itself when it has a folder, else the first match on PATH.
export function findOnPath(bin, { platform = process.platform, env = process.env, exists = isFile } = {}) {
  if (!bin) return null;
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const exts = win ? String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map(e => e.toLowerCase()) : [];
  const variants = file => (!win || exts.some(e => file.toLowerCase().endsWith(e)) ? [file] : exts.map(e => file + e));
  if (win ? /[\\/]/.test(bin) : bin.includes("/")) return variants(bin).find(exists) || null;
  const dirs = String(env.PATH || env.Path || "").split(win ? ";" : ":").map(d => d.replace(/^"(.*)"$/, "$1")).filter(Boolean);
  for (const dir of dirs) {
    for (const file of variants(p.join(dir, bin))) if (exists(file)) return file;
  }
  return null;
}

// npm's cmd-shim ends its .cmd with   "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
// (older ones: "%~dp0\node_modules\pkg\cli.js" %*). The target, and node.exe when npm put one there.
export function shimTarget(file, { read = f => fs.readFileSync(f, "utf8"), exists = isFile } = {}) {
  let text;
  try { text = read(file); } catch { return null; }
  const m = /"%(?:dp0%|~dp0)\\([^"%]+)"\s+%\*/i.exec(text);
  if (!m) return null;
  const dir = path.win32.dirname(file);
  const node = path.win32.join(dir, "node.exe");
  return { file: path.win32.join(dir, m[1]), node: exists(node) ? node : null };
}

// cmd.exe quoting (as cross-spawn does it): each argument quoted for the C runtime, then every cmd
// metacharacter escaped with ^, twice when the file is a batch script: its %* (or %1) is parsed once
// more inside it, where a quote in a link ("&cmd&") would otherwise end the quoting and run cmd.
const META = /([()\][%!^"`<>&|;, *?])/g;
function cmdArg(arg, twice) {
  let text = String(arg);
  if (/[\r\n]/.test(text)) throw new Error("cmd.exe không nhận tham số nhiều dòng");
  text = `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`.replace(META, "^$1");
  return twice ? text.replace(META, "^$1") : text;
}

// { cmd, args, verbatim } to give spawn for running bin with args.
export function resolveCommand(bin, args = [], { platform = process.platform, env = process.env, exists = isFile, read } = {}) {
  if (platform !== "win32") return { cmd: bin, args };
  const file = findOnPath(bin, { platform, env, exists });
  if (!file) return { cmd: bin, args }; // spawn reports ENOENT
  if (!/\.(cmd|bat)$/i.test(file)) return { cmd: file, args };
  const target = shimTarget(file, { read, exists });
  if (target && /\.exe$/i.test(target.file)) return { cmd: target.file, args };
  if (target && /\.[cm]?js$/i.test(target.file)) return { cmd: target.node || process.execPath, args: [target.file, ...args] };
  const line = [path.win32.normalize(file).replace(META, "^$1"), ...args.map(a => cmdArg(a, true))].join(" ");
  return { cmd: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function spawnCommand(bin, args = [], options = {}) {
  const r = resolveCommand(bin, args);
  return spawn(r.cmd, r.args, { windowsHide: true, ...options, ...(r.verbatim ? { windowsVerbatimArguments: true } : {}) });
}

// Python 3 as a command: cfg.python is a string ("python3") or a list (["py", "-3"]).
export const pythonCommand = python => {
  const [cmd, ...pre] = Array.isArray(python) ? python : [python || "python3"];
  return { cmd, pre, label: [cmd, ...pre].join(" ") };
};

// Windows has no python3 by default: the py launcher (python.org installs it), else python.
export function defaultPython({ platform = process.platform, env = process.env, exists = isFile } = {}) {
  if (platform !== "win32") return "python3";
  return findOnPath("py", { platform, env, exists }) ? ["py", "-3"] : "python";
}

// Stops a process. Windows has no SIGTERM: the whole tree goes at once (taskkill /T /F), since a
// killed node.exe would leave the agent's own children running.
export function stopProcess(child, { force = false, platform = process.platform } = {}) {
  if (!child || child.exitCode != null || child.signalCode != null) return; // already exited
  if (platform === "win32" && child.pid) {
    const kill = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    kill.on("error", () => child.kill());
    return;
  }
  child.kill(force ? "SIGKILL" : "SIGTERM");
}
