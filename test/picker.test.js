// The folder dialog with the system commands faked: no dialog opens.
import test from "node:test";
import assert from "node:assert/strict";
import { createPicker, windowsScript } from "../server/picker.js";

test("picker: macOS asks osascript, Windows asks PowerShell; cancel is null; one dialog at a time", async () => {
  const seen = [];
  const answers = [];
  const run = async (cmd, args) => { seen.push([cmd, args]); return answers.shift(); };

  const mac = createPicker({ platform: "darwin", run });
  answers.push({ code: 0, stdout: "/Users/me/Game Projects/\n", stderr: "" });
  assert.equal(await mac.pick('Chọn "thư mục"'), "/Users/me/Game Projects");
  assert.equal(seen[0][0], "osascript");
  assert.equal(seen[0][1].at(-1), 'POSIX path of (choose folder with prompt "Chọn \\"thư mục\\"")');
  answers.push({ code: 1, stdout: "", stderr: "execution error: User canceled. (-128)" });
  assert.equal(await mac.pick("x"), null);
  answers.push({ code: 1, stdout: "", stderr: "execution error: something else" });
  await assert.rejects(mac.pick("x"), error => error.status === 500 && /something else/.test(error.message));

  const win = createPicker({ platform: "win32", run });
  answers.push({ code: 0, stdout: "D:\\Games\\Thư mục\r\n", stderr: "" });
  assert.equal(await win.pick("Chọn 'thư mục'"), "D:\\Games\\Thư mục");
  const [cmd, args] = seen.at(-1);
  assert.equal(cmd, "powershell.exe");
  assert.ok(args.includes("-STA") && args.includes("-NoProfile"));
  const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
  assert.equal(script, windowsScript("Chọn 'thư mục'"));
  assert.match(script, /\$dialog\.Description = 'Chọn ''thư mục'''/);
  assert.match(script, /OutputEncoding = \[System\.Text\.Encoding\]::UTF8/);
  answers.push({ code: 0, stdout: "", stderr: "" });
  assert.equal(await win.pick("x"), null, "cancelled");
  answers.push({ code: 0, stdout: "C:\\\r\n", stderr: "" });
  assert.equal(await win.pick("x"), "C:\\", "a drive root stays a root");

  let release;
  const slow = createPicker({ platform: "darwin", run: () => new Promise(resolve => { release = resolve; }) });
  const first = slow.pick("x");
  await assert.rejects(slow.pick("y"), error => error.status === 409);
  release({ code: 0, stdout: "/tmp/\n", stderr: "" });
  assert.equal(await first, "/tmp");

  const bare = createPicker({ platform: "linux", run: async () => { throw Object.assign(new Error("spawn zenity ENOENT"), { code: "ENOENT" }); } });
  await assert.rejects(bare.pick("x"), error => error.status === 501);
});
