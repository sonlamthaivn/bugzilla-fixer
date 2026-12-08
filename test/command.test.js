// Commands across systems. Windows is simulated (PATH, PATHEXT, npm's .cmd shims, cmd.exe quoting):
// these tests run anywhere; a real Windows still has to be tried by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { defaultPython, findOnPath, pythonCommand, resolveCommand, shimTarget, spawnCommand, stopProcess } from "../server/command.js";

const NPM = "C:\\Users\\me\\AppData\\Roaming\\npm";
const ENV = { PATH: `${NPM};C:\\Program Files\\Git\\cmd;"C:\\Tools"`, PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" };
const FILES = new Set([
  `${NPM}\\claude`, `${NPM}\\claude.cmd`, `${NPM}\\claude.ps1`, // npm puts all three; only the .cmd runs
  `${NPM}\\codex.cmd`, "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Tools\\agy.exe", "C:\\Tools\\old.bat", "C:\\Tools\\py.exe",
]);
const SHIMS = {
  // cmd-shim 4+ (npm 7+)
  [`${NPM}\\claude.cmd`]: '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n'
    + 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n'
    + 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
  // older cmd-shim
  [`${NPM}\\codex.cmd`]: '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n'
    + '  @SETLOCAL\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)',
  "C:\\Tools\\old.bat": "@echo off\r\nsomething %*\r\n",
};
const read = file => { if (file in SHIMS) return SHIMS[file]; throw new Error("ENOENT"); };
const WIN = { platform: "win32", env: ENV, exists: f => FILES.has(f), read };

test("command: Windows finds commands with PATHEXT, never npm's extensionless sh script", () => {
  assert.equal(findOnPath("claude", WIN), `${NPM}\\claude.cmd`);
  assert.equal(findOnPath("git", WIN), "C:\\Program Files\\Git\\cmd\\git.exe");
  assert.equal(findOnPath("agy", WIN), "C:\\Tools\\agy.exe", "a quoted PATH entry");
  assert.equal(findOnPath("C:\\Tools\\agy", WIN), "C:\\Tools\\agy.exe");
  assert.equal(findOnPath("C:\\Tools\\agy.exe", WIN), "C:\\Tools\\agy.exe");
  assert.equal(findOnPath("nothing", WIN), null);
  const posix = { platform: "linux", env: { PATH: "/usr/bin:/opt/x" }, exists: f => f === "/opt/x/claude" };
  assert.equal(findOnPath("claude", posix), "/opt/x/claude");
  assert.equal(findOnPath("/opt/x/claude", posix), "/opt/x/claude");
});

test("command: npm shims run their script with node, so a multi-line prompt passes unchanged", () => {
  const prompt = 'line 1\nline 2 "quoted" & | %PATH% ^ <x>';
  assert.deepEqual(resolveCommand("claude", ["-p", prompt], WIN),
    { cmd: process.execPath, args: [`${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`, "-p", prompt] });
  assert.deepEqual(resolveCommand("codex", ["exec", "-"], WIN),
    { cmd: process.execPath, args: [`${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`, "exec", "-"] });
  assert.deepEqual(resolveCommand("agy", [`--print=${prompt}`], WIN), { cmd: "C:\\Tools\\agy.exe", args: [`--print=${prompt}`] });
  assert.deepEqual(resolveCommand("nothing", ["x"], WIN), { cmd: "nothing", args: ["x"] }, "spawn reports ENOENT");
  assert.deepEqual(resolveCommand("claude", ["x"], { platform: "darwin" }), { cmd: "claude", args: ["x"] });
  const withNode = shimTarget(`${NPM}\\claude.cmd`, { read, exists: f => f === `${NPM}\\node.exe` });
  assert.equal(withNode.node, `${NPM}\\node.exe`, "the node.exe npm put next to the shim");
});

test("command: other .bat/.cmd files go through cmd.exe, quoted and escaped twice (they parse %* again); one line only", () => {
  const r = resolveCommand("C:\\Tools\\old.bat", ["a b", 'say "hi" & exit'], WIN);
  assert.equal(r.cmd, ENV.ComSpec);
  assert.equal(r.verbatim, true);
  assert.deepEqual(r.args, ["/d", "/s", "/c", '"C:\\Tools\\old.bat ^^^"a^^^ b^^^" ^^^"say^^^ \\^^^"hi\\^^^"^^^ ^^^&^^^ exit^^^""']);
  // A link that tries to close the quoting: no & is left unescaped after cmd.exe's first parse.
  const link = 'http://bz/buglist.cgi?a=1&b="&calc&"';
  const line = resolveCommand("C:\\Tools\\old.bat", [link], WIN).args[3];
  const firstParse = line.slice(1, -1).replace(/\^(.)/g, "$1");
  assert.doesNotMatch(firstParse.replace(/\^./g, ""), /[&|<>"]/, "every special character and quote is still escaped for the batch file");
  assert.throws(() => resolveCommand("C:\\Tools\\old.bat", ["two\nlines"], WIN), /nhiều dòng/);
});

test("command: Python is python3, or the py launcher on Windows", () => {
  assert.deepEqual(pythonCommand("python3"), { cmd: "python3", pre: [], label: "python3" });
  assert.deepEqual(pythonCommand(["py", "-3"]), { cmd: "py", pre: ["-3"], label: "py -3" });
  assert.equal(pythonCommand(undefined).cmd, "python3");
  assert.equal(defaultPython({ platform: "darwin" }), "python3");
  assert.deepEqual(defaultPython(WIN), ["py", "-3"]);
  assert.equal(defaultPython({ ...WIN, exists: () => false }), "python");
});

test("command: arguments reach the program unchanged; a running process can be stopped", async () => {
  const arg = 'a "b" & c | %d% \n e';
  const child = spawnCommand(process.execPath, ["-e", "process.stdout.write(process.argv[1])", arg]);
  let out = "";
  child.stdout.on("data", d => { out += d; });
  await new Promise(resolve => child.on("close", resolve));
  assert.equal(out, arg);
  stopProcess(child); // already exited: nothing happens

  const sleeper = spawnCommand(process.execPath, ["-e", "setTimeout(() => {}, 20000)"]);
  const closed = new Promise(resolve => sleeper.on("close", (code, signal) => resolve({ code, signal })));
  stopProcess(sleeper);
  const { code, signal } = await closed;
  assert.ok(signal || code !== 0, "it stopped early");
});
