# Bugzilla Fixer: kiểm tra máy Windows trước khi dùng. Chạy lại bao nhiêu lần cũng được.
# Bấm đúp setup.cmd, hoặc trong cửa sổ lệnh:
#   setup.cmd                kiểm tra Node.js, Python, git, agent CLI và skill đi kèm
#   setup.cmd -Autostart     tự chạy trợ lý mỗi khi bạn đăng nhập Windows
#   setup.cmd -NoAutostart   bỏ tự chạy
# File này lưu UTF-8 có BOM: Windows PowerShell 5.1 cần BOM để đọc đúng tiếng Việt.
param([switch]$Autostart, [switch]$NoAutostart)

$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot
$root = (Get-Location).Path
$script:missing = $false
$script:agents = 0
$env:PYTHONUTF8 = '1' # as the server runs it: UTF-8 even when the output is a pipe

function Ok($text) { Write-Host "  [ok] $text" -ForegroundColor Green }
function Bad($text) { Write-Host "  [!!] $text" -ForegroundColor Red; $script:missing = $true }
function Note($text) { Write-Host "  [--] $text" -ForegroundColor Yellow }
function Which($name) {
  $found = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $found.Path }
}
function Agent($cmd, $name, $hint, [string[]]$places) {
  $bin = Which $cmd
  if (-not $bin) { $bin = $places | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1 }
  if ($bin) { Ok "${name}: $bin"; $script:agents++ } else { Note "$name chưa cài ($hint)" }
}

Write-Host 'Bugzilla Fixer: kiểm tra máy'

$node = Which 'node'
if ($node) {
  $version = "$(& $node -v)".Trim() -replace '^v', ''
  $major = 0
  [void][int]::TryParse(($version -split '\.')[0], [ref]$major)
  if ($major -ge 22) { Ok "Node.js v$version" }
  else { Bad "Node.js v$version đã cũ, cần 22 trở lên: winget install OpenJS.NodeJS.LTS (hoặc bản LTS ở https://nodejs.org)" }
} else {
  Bad 'Chưa có Node.js 22+: winget install OpenJS.NodeJS.LTS (hoặc bản LTS ở https://nodejs.org)'
}

# The server runs Python the same way: the py launcher when there is one, else python.
if (Which 'py') { $pyCmd = 'py'; $pyPre = @('-3') } else { $pyCmd = 'python'; $pyPre = @() }
$pyLabel = (@($pyCmd) + $pyPre) -join ' '
$pyOk = $false
$probe = 'import platform, sys; print(platform.python_version()); sys.exit(0 if sys.version_info >= (3, 8) else 1)'
$pyBin = Which $pyCmd
if ($pyBin) {
  $pyVersion = "$(& $pyCmd @pyPre -c $probe 2>$null)".Trim()
  if ($LASTEXITCODE -eq 0) { Ok "Python $pyVersion ($pyLabel)"; $pyOk = $true }
  elseif ($pyVersion) { Bad "Python $pyVersion đã cũ, cần 3.8 trở lên: winget install Python.Python.3.13" }
  elseif ($pyBin -like '*\WindowsApps\*') { Bad 'Lệnh python mới chỉ là lối tắt tới Microsoft Store, chưa có Python thật: winget install Python.Python.3.13' }
  else { Bad "$pyLabel không chạy được Python 3: winget install Python.Python.3.13" }
} else {
  Bad 'Chưa có Python 3.8+: winget install Python.Python.3.13 (hoặc https://www.python.org/downloads/)'
}

if (Which 'git') { Ok ("$(& git --version)".Trim()) } else { Bad 'Chưa có git: winget install Git.Git' }

$homeDir = $env:USERPROFILE
Agent 'claude' 'Claude Code' 'npm install -g @anthropic-ai/claude-code' @("$homeDir\.local\bin\claude.exe")
Agent 'codex' 'Codex' 'npm install -g @openai/codex' @("$homeDir\.local\bin\codex.exe")
Agent 'agy' 'Antigravity' 'cài theo hướng dẫn của Google Antigravity' @("$homeDir\.gemini\bin\agy.exe", "$homeDir\.local\bin\agy.exe")
if ($script:agents -eq 0) { Bad 'Cần ít nhất một agent CLI ở trên. Cài xong thì mở nó một lần để đăng nhập (ví dụ: chạy claude).' }

if ($pyOk) {
  & $pyCmd @pyPre 'skill\bugzilla-bugfix\scripts\selftest.py' *> $null
  if ($LASTEXITCODE -eq 0) { Ok 'Skill bugzilla-bugfix tự kiểm tra: ổn' }
  else { Note "Skill tự kiểm tra chưa qua: chạy $pyLabel skill\bugzilla-bugfix\scripts\selftest.py để xem lỗi" }
}

$port = '4870'
if ($node) {
  $js = "const { loadConfig } = await import('./server/config.js'); console.log(loadConfig().port)"
  $read = "$(& $node --input-type=module -e $js 2>$null)".Trim()
  if ($LASTEXITCODE -eq 0 -and $read) { $port = $read }
}
$url = "http://127.0.0.1:$port"

# Autostart: a shortcut in the Startup folder runs the server in a minimized window at sign-in.
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Bugzilla Fixer.lnk'
if ($NoAutostart) {
  if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
  Ok 'Đã bỏ tự chạy khi đăng nhập. Trợ lý đang chạy (cửa sổ thu nhỏ) vẫn chạy tới khi bạn đóng cửa sổ đó.'
} elseif ($Autostart) {
  if ($script:missing) {
    Note 'Chưa bật tự chạy: cài đủ các mục [!!] trước đã.'
  } else {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
    $link.TargetPath = $node
    $link.Arguments = '"' + (Join-Path $root 'server\index.js') + '"'
    $link.WorkingDirectory = $root
    $link.WindowStyle = 7
    $link.Description = 'Bugzilla Fixer'
    $link.Save()
    $listening = Get-NetTCPConnection -LocalPort ([int]$port) -State Listen -ErrorAction SilentlyContinue
    if (-not $listening) { Invoke-Item -LiteralPath $shortcut }
    Ok "Trợ lý sẽ tự chạy (cửa sổ thu nhỏ) mỗi khi bạn đăng nhập Windows, và đang chạy ở $url."
  }
}

Write-Host ''
if ($script:missing) {
  Write-Host 'Còn thiếu vài thứ ở trên ([!!]): cài xong thì mở cửa sổ mới và chạy lại setup.cmd nhé.'
  exit 1
}
Write-Host 'Xong! Chạy trợ lý:'
Write-Host "  bấm đúp start.cmd   (mở luôn trình duyệt tới $url)"
Write-Host '  hoặc: npm run app'
Write-Host 'Lần đầu: đăng nhập Bugzilla, rồi chọn thư mục chứa các repo game ở trang Cài đặt.'
