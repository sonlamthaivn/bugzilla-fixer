# bugzilla-bugfix: hướng dẫn sử dụng

Skill này đi kèm Bugzilla Fixer, trong thư mục `skill/bugzilla-bugfix` của repo. Giao diện web dùng thẳng thư mục này, bạn không cần cài gì thêm. Phần dưới dành cho ai muốn gọi skill ngay trong chat của Claude Code, Codex hoặc Antigravity, không qua giao diện.

## Cài vào agent (tuỳ chọn)

Tạo liên kết từ thư mục skill của agent tới thư mục này. Chỉ có một bản: `git pull` repo là skill được cập nhật theo.

macOS / Linux, chạy ở thư mục repo:

```bash
mkdir -p ~/.claude/skills && ln -s "$PWD/skill/bugzilla-bugfix" ~/.claude/skills/bugzilla-bugfix   # Claude Code
mkdir -p ~/.codex/skills && ln -s "$PWD/skill/bugzilla-bugfix" ~/.codex/skills/bugzilla-bugfix     # Codex
```

Windows, mở Command Prompt ở thư mục repo:

```bat
mkdir "%USERPROFILE%\.claude\skills"
mklink /J "%USERPROFILE%\.claude\skills\bugzilla-bugfix" "%CD%\skill\bugzilla-bugfix"
```

(Codex: thay `.claude` bằng `.codex`.) Trên Windows, lệnh `python3` trong tài liệu này là `py -3`.

## Dùng hằng ngày

Mở agent ở repo game, dán link rồi nói việc cần làm:

- `xử lý các bug trong list này: https://bugzilla.example.com/buglist.cgi?...`
- `sửa bug https://bugzilla.example.com/show_bug.cgi?id=12345`
- `xử lý 12345, 12346, 12350`
- Gọi thẳng skill: Claude Code `/bugzilla-bugfix <link>`, Codex `$bugzilla-bugfix <link>`.

Skill sẽ đọc bug, ảnh và video, phân loại, sửa những bug đã rõ, kiểm tra, rồi chuyển trạng thái kèm comment ngắn:

| Loại | Trên Bugzilla |
|---|---|
| Đã sửa | RESOLVED FIXED + comment |
| Tester cần bổ sung thông tin | RESOLVED NeedInfo + comment hỏi cụ thể |
| Nên làm sau (hiệu năng, refactor lớn…) | RESOLVED LATER + lý do |
| Không phải lỗi | RESOLVED WONTFIX + lý do |
| Cần **bạn** quyết định | Giữ nguyên, báo bạn ở đầu báo cáo kèm phương án |

Code không được commit. Muốn commit thì nói "commit".

### Bug "chỉ gặp 1 lần", "thỉnh thoảng", "khó tái hiện"

Khi đọc bug, script tự gắn cờ `intermittent` nếu tester viết kiểu "chỉ gặp 1 lần", "thỉnh thoảng", "đôi khi", "lúc được lúc không", "ngẫu nhiên", "không tái hiện được", "tỉ lệ 2/10"… (có dấu hay không dấu đều nhận). Với các bug này skill làm theo `references/intermittent-bugs.md`:

1. Vắt kiệt bằng chứng: video quanh thời điểm lỗi (0,25 giây/khung), thiết bị, thao tác ngay trước đó, lịch sử git của tính năng.
2. Tìm "cửa sổ" gây lỗi trong code: tải xong muộn sau khi đã đổi màn, timer/listener không được gỡ, bấm 2 lần, ẩn/hiện app giữa chừng, dữ liệu theo ngày/phiên, ngẫu nhiên, tích tụ sau khi chơi lâu.
3. Dựng kịch bản tái hiện chắc chắn (test offline ép đúng thời điểm). Tái hiện được thì sửa tận gốc và giữ test đó lại.
4. Quyết định:
   - **Đã sửa:** chứng minh được nguyên nhân. Comment ghi rõ điều kiện gây lỗi và cách thử lại.
   - **NeedInfo:** chưa chứng minh được. Hỏi đúng trọng tâm: tần suất, thao tác ngay trước lỗi, thiết bị/phiên bản, video có cả vài giây trước, log vConsole, kèm các điều kiện nghi ngờ để tester thử.
   - **Later:** lỗi giao diện nhỏ, gặp 1 lần, không tìm thấy gì.
   - **Hỏi bạn:** tester đã trả lời mà vẫn không tái hiện được. Bạn chọn để Later, thêm log chẩn đoán, hoặc đóng WORKSFORME.

Lỗi nặng (crash, treo, kẹt thao tác, mất tiến trình, mất tiền/vàng, lỗi thanh toán) không bao giờ bị đẩy sang Later chỉ vì khó tái hiện. Và không bao giờ đánh Won't fix với lý do "không tái hiện được".

## Dùng trong Antigravity

- Cách gọi giống hệt: dán link Bugzilla và nói "xử lý các bug này", hoặc gõ `/bugzilla-bugfix <link>`.
- Lần đầu, Antigravity sẽ hỏi quyền đọc thư mục skill (nằm ngoài repo game) và quyền chạy `python3 .../bugzilla.py`. Chọn cho phép luôn.
- Muốn khỏi bị hỏi, thêm vào *Settings → General → Global Permissions* (app) hoặc `~/.gemini/antigravity-cli/settings.json` (CLI), với `<repo>` là đường dẫn tuyệt đối tới thư mục Bugzilla Fixer:

```json
{ "permissions": { "allow": [
  "read_file(<repo>/skill/bugzilla-bugfix)",
  "command(python3 <repo>/skill/bugzilla-bugfix/scripts/bugzilla.py)"
] } }
```

- Nếu bật Terminal Sandbox của Antigravity, cần cho phép mạng tới Bugzilla, nếu không script không tải được bug.

## Sau khi nhận báo cáo

- Trả lời các mục "Cần bạn xác nhận" ngay trong chat; skill làm tiếp và chuyển trạng thái các bug đó.
- Khi tester trả lời NeedInfo hoặc reopen bug: gửi lại đúng link list cũ. Những bug này được nhận lại tự động.

## Mẹo cho nhanh, đỡ token

- Gửi link list chỉ gồm bug đang mở của bạn (saved search). Bug đã đóng và bug của người khác tự bị bỏ qua.
- List dài: chia đợt khoảng 15–20 bug.
- Có thể nói thêm, ví dụ "chỉ sửa, chưa chuyển trạng thái" hoặc "không cần xem video".

## Game hoặc server mới

Các lệnh dưới chạy ở thư mục repo Bugzilla Fixer (`K=skill/bugzilla-bugfix/scripts/bugzilla.py`).

- Game mới: lần đầu skill sẽ hỏi repo nằm ở đâu, rồi tự lưu. Lưu tay: `python3 $K map set "<Tên product>" <đường-dẫn-repo> --branch <nhánh>`
- Server hoặc tài khoản mới, đổi mật khẩu: đăng nhập trong giao diện Bugzilla Fixer, hoặc tự chạy `python3 $K config set-server <url> --login <email>` trong terminal: script hỏi mật khẩu (đừng gõ mật khẩu trên dòng lệnh hay dán vào chat). Dùng API key thì thêm `--api-key <key>`.
- Xem cấu hình (mật khẩu được che): `python3 $K config show`

Mật khẩu chỉ nằm trong `~/.config/bugzilla-kit/config.json` (Windows: `%USERPROFILE%\.config\bugzilla-kit\config.json`), trong thư mục tài khoản máy của bạn. Có thể dùng API key thay mật khẩu (Bugzilla → Preferences → API Keys), nhưng link saved search cần đăng nhập bằng mật khẩu.

## Lệnh tay (khi cần)

```bash
K=skill/bugzilla-bugfix/scripts/bugzilla.py
python3 $K fetch "<link>"                       # tải bug -> thư mục làm việc (digest.md, plan.json)
python3 $K apply <thư-mục>/plan.json --dry-run  # xem trước thay đổi
python3 $K apply <thư-mục>/plan.json            # chuyển trạng thái + comment
python3 $K update 12345 --action fixed --comment "Đã sửa: ..."
python3 $K update 12345 --action needinfo --comment "Cần thêm thông tin: ..." --attach ~/Desktop/anh.png   # kèm ảnh
python3 $K report <thư-mục>/plan.json --csv ~/Downloads/bugs.csv   # xuất file cho Google Sheet
python3 $K statuses                             # trạng thái/resolution của server
python3 skill/bugzilla-bugfix/scripts/selftest.py   # tự kiểm tra kit (không đụng server thật)
```
