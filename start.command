#!/bin/zsh
# Trợ Lý Fix Bug (macOS): bấm đúp để chạy, trình duyệt tự mở trang của trợ lý. Đóng cửa sổ này để dừng.
cd "${0:A:h}" || exit 1
command -v node >/dev/null || source ~/.zshrc >/dev/null 2>&1 # Node.js from nvm and the like
command -v node >/dev/null || { echo "Chưa có Node.js 22+: chạy ./setup.sh để xem cách cài."; exit 1; }
exec node server/index.js --open
