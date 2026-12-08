#!/usr/bin/env bash
# Trợ Lý Fix Bug: kiểm tra máy (macOS, Linux) trước khi dùng. Chạy lại bao nhiêu lần cũng được.
#   ./setup.sh                 kiểm tra Node.js, Python, git, agent CLI và skill đi kèm
#   ./setup.sh --autostart     (macOS) tự chạy trợ lý mỗi khi bạn đăng nhập máy
#   ./setup.sh --no-autostart  bỏ tự chạy
set -u
cd "$(dirname "$0")" || exit 1
ROOT="$(pwd -P)"
LABEL="local.tro-ly-fix-bug"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

case "${1:-}" in
  "") want="" ;;
  --autostart) want="on" ;;
  --no-autostart) want="off" ;;
  -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
  *) echo "Không hiểu tuỳ chọn: $1 (xem ./setup.sh --help)"; exit 2 ;;
esac

missing=0
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; missing=1; }
note() { printf '  \033[33m•\033[0m %s\n' "$*"; }
is_mac() { [ "$(uname -s)" = "Darwin" ]; }
xml() { local s="${1//&/&amp;}"; s="${s//</&lt;}"; printf '%s' "${s//>/&gt;}"; }

echo "Trợ Lý Fix Bug: kiểm tra máy"

if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
  if [ "${major:-0}" -ge 22 ] 2>/dev/null; then ok "Node.js $(node -v)"
  else bad "Node.js $(node -v) đã cũ, cần 22 trở lên: bản LTS ở https://nodejs.org$(is_mac && printf ' (hoặc: brew install node)')"; fi
else
  bad "Chưa có Node.js 22+: tải bản LTS ở https://nodejs.org$(is_mac && printf ' (hoặc: brew install node)')"
fi

has_python=0
if command -v python3 >/dev/null 2>&1 && python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' >/dev/null 2>&1; then
  ok "Python $(python3 -c 'import platform; print(platform.python_version())')"
  has_python=1
else
  bad "Chưa có Python 3.8+: $(is_mac && printf 'xcode-select --install (hoặc: brew install python)' || printf 'cài gói python3 của hệ điều hành')"
fi

if command -v git >/dev/null 2>&1 && git --version >/dev/null 2>&1; then ok "$(git --version)"
else bad "Chưa có git: $(is_mac && printf 'xcode-select --install' || printf 'cài gói git của hệ điều hành')"; fi

agents=0
agent() { # command, name, how to install, other places installers use
  local cmd="$1" name="$2" hint="$3" bin
  shift 3
  bin="$(command -v "$cmd" 2>/dev/null)"
  for p in "$@"; do [ -z "$bin" ] && [ -x "$p" ] && bin="$p"; done
  if [ -n "$bin" ]; then ok "$name: $bin"; agents=$((agents + 1)); else note "$name chưa cài ($hint)"; fi
}
agent claude "Claude Code" "npm install -g @anthropic-ai/claude-code" "$HOME/.local/bin/claude"
agent codex "Codex" "npm install -g @openai/codex" "$HOME/.local/bin/codex" /opt/homebrew/bin/codex /usr/local/bin/codex \
  /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex
agent agy "Antigravity" "cài theo hướng dẫn của Google Antigravity" "$HOME/.gemini/bin/agy" "$HOME/.local/bin/agy"
[ "$agents" -gt 0 ] || bad "Cần ít nhất một agent CLI ở trên. Cài xong thì mở nó một lần để đăng nhập (ví dụ: chạy claude)."

if [ "$has_python" = 1 ]; then
  if python3 skill/bugzilla-bugfix/scripts/selftest.py >/dev/null 2>&1; then ok "Skill bugzilla-bugfix tự kiểm tra: ổn"
  else note "Skill tự kiểm tra chưa qua: chạy python3 skill/bugzilla-bugfix/scripts/selftest.py để xem lỗi"; fi
fi

chmod +x start.command 2>/dev/null
port="$(node --input-type=module -e 'const { loadConfig } = await import("./server/config.js"); console.log(loadConfig().port)' 2>/dev/null || echo 4870)"

uid="$(id -u)"
loaded() { launchctl print "gui/$uid/$LABEL" >/dev/null 2>&1; }
unload() { # bootout returns before the job is gone, and a bootstrap right after it fails
  loaded || return 0
  launchctl bootout "gui/$uid/$LABEL" >/dev/null 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do loaded || return 0; sleep 0.5; done
}

if [ "$want" = "off" ]; then
  if is_mac; then
    unload
    rm -f "$PLIST"
    ok "Đã bỏ tự chạy khi đăng nhập (trợ lý chạy nền cũng đã dừng)."
  fi
elif [ "$want" = "on" ]; then
  if ! is_mac; then
    note "Tự chạy khi đăng nhập mới làm sẵn cho macOS."
  elif [ "$missing" != 0 ]; then
    note "Chưa bật tự chạy: cài đủ các mục ✗ trước đã."
  else
    # launchd starts with a bare PATH: keep this shell's, so the agents and Python are found.
    mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data"
    tmp="$(mktemp)"
    cat > "$tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$(xml "$(command -v node)")</string><string>$(xml "$ROOT/server/index.js")</string></array>
  <key>WorkingDirectory</key><string>$(xml "$ROOT")</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml "$PATH")</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$(xml "$ROOT/data/server.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$ROOT/data/server.log")</string>
</dict></plist>
EOF
    chmod 644 "$tmp"
    if cmp -s "$tmp" "$PLIST" && loaded; then
      # Same settings: reloading would only stop the agents of the runs under way.
      rm -f "$tmp"
      ok "Tự chạy đã bật từ trước: trợ lý ở http://127.0.0.1:$port (log: data/server.log)."
    else
      unload
      mv "$tmp" "$PLIST"
      if launchctl bootstrap "gui/$uid" "$PLIST"; then
        ok "Trợ lý sẽ tự chạy mỗi khi bạn đăng nhập máy, và đang chạy ở http://127.0.0.1:$port (log: data/server.log)."
      else
        bad "Không bật được tự chạy (launchctl)."
      fi
    fi
  fi
fi

echo
if [ "$missing" = 0 ]; then
  echo "Xong! Chạy trợ lý:"
  echo "  npm run app        (mở luôn trình duyệt tới http://127.0.0.1:$port)"
  is_mac && echo "  hoặc bấm đúp start.command trong Finder"
  echo "Lần đầu: đăng nhập Bugzilla, rồi chọn thư mục chứa các repo game ở trang Cài đặt."
else
  echo "Còn thiếu vài thứ ở trên (✗): cài xong thì chạy lại ./setup.sh nhé."
  exit 1
fi
