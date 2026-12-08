// The system's "choose a folder" dialog, opened on the machine the server runs on: the user's own
// (the server only listens on loopback). One dialog at a time; null when the user cancels.
import { spawn } from "node:child_process";
import { HttpError } from "./errors.js";

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

const appleString = s => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const psString = s => `'${String(s).replace(/'/g, "''")}'`;

// Windows PowerShell 5.1 ships with every Windows 10/11. -STA for WinForms; a topmost owner form so the
// dialog opens above the browser; UTF-8 output so Vietnamese folder names survive.
export function windowsScript(title) {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    `$dialog.Description = ${psString(title)}`,
    "$dialog.ShowNewFolderButton = $false",
    "if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }",
    "$owner.Dispose()",
  ].join("\n");
}

// "/Users/me/games/\n" -> "/Users/me/games"; a root stays a root ("/", "C:\").
const trimFolder = text => {
  const folder = String(text || "").trim();
  const trimmed = folder.replace(/[\\/]+$/, "");
  if (!trimmed) return folder;
  return /^[A-Za-z]:$/.test(trimmed) ? trimmed + "\\" : trimmed;
};

async function pickFolder(platform, title, run) {
  if (platform === "darwin") {
    // "activate" brings osascript's dialog in front of the browser. Cancel: exit 1, error -128.
    const r = await run("osascript", ["-e", "activate", "-e", `POSIX path of (choose folder with prompt ${appleString(title)})`]);
    if (r.code === 0) return trimFolder(r.stdout) || null;
    if (/-128/.test(r.stderr)) return null;
    throw new Error(r.stderr.trim() || `osascript exited with ${r.code}`);
  }
  if (platform === "win32") {
    const encoded = Buffer.from(windowsScript(title), "utf16le").toString("base64");
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `powershell exited with ${r.code}`);
    return trimFolder(r.stdout) || null;
  }
  for (const [cmd, args] of [["zenity", ["--file-selection", "--directory", `--title=${title}`]], ["kdialog", ["--getexistingdirectory", ".", "--title", title]]]) {
    let r;
    try { r = await run(cmd, args); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    return r.code === 0 ? trimFolder(r.stdout) || null : null;
  }
  throw new HttpError(501, "Máy này không có hộp chọn thư mục (cần zenity hoặc kdialog): bạn dán đường dẫn vào ô nhé.");
}

export function createPicker({ platform = process.platform, run = runCommand } = {}) {
  let open = false;
  return {
    async pick(title = "Chọn thư mục") {
      if (open) throw new HttpError(409, "Hộp chọn thư mục đang mở: bạn xem trên màn hình nhé (có thể nó nằm sau cửa sổ trình duyệt).");
      open = true;
      try {
        return await pickFolder(platform, title, run);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(500, `Không mở được hộp chọn thư mục (${error.message}): bạn dán đường dẫn vào ô nhé.`);
      } finally {
        open = false;
      }
    },
  };
}
