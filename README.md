# Bugzilla Fixer

Giao diện web chạy trên máy bạn để xử lý bug Bugzilla bằng AI: dán link, chọn dự án, bấm một nút. Agent (Claude Code, Codex hoặc Antigravity, chạy bằng tài khoản của chính bạn) sửa những bug đã rõ trong repo game và cập nhật Bugzilla; bug nào cần thêm thông tin hoặc cần bạn quyết định sẽ hiện ra một trang để bạn trả lời từng bug, rồi agent sửa tiếp.

Trợ lý xưng "mình" và gọi bạn là "bạn". Comment gửi tester cũng vậy: chào người tạo bug bằng tên rồi cảm ơn họ (xem *Comment gửi tester*). Prompt gửi agent giữ giọng trung tính.

## Cài đặt

Mỗi người cài trên máy mình và dùng tài khoản Bugzilla, agent AI của chính mình. Không cần `npm install`: trợ lý không dùng thư viện ngoài.

### Cần có

- **Node.js 22** trở lên.
- **Python 3.8** trở lên (script của skill chỉ dùng thư viện chuẩn).
- **git**.
- Ít nhất một **agent CLI**, chạy bằng tài khoản của bạn:
  - **Claude Code** (`claude`), mặc định: `npm install -g @anthropic-ai/claude-code`;
  - **Codex** (`codex`): `npm install -g @openai/codex` (trên macOS, bản đi kèm ChatGPT.app cũng dùng được);
  - **Antigravity** (`agy`): cài theo hướng dẫn của Google.

  Cài xong, chạy CLI đó một lần trong terminal để đăng nhập. Chọn engine ở ô **Engine** khi tạo lượt; engine chưa cài hiện "(chưa cài)".
- Tài khoản Bugzilla của bạn (xem *Đăng nhập Bugzilla*).

Script `setup` kiểm tra tất cả những thứ trên, chỉ lệnh cài cái còn thiếu và chạy thử skill. Nó không cài gì và không đổi gì trên máy, trừ khi bạn bật *tự chạy* (xem dưới). Chạy lại bao nhiêu lần cũng được.

### macOS

```bash
git clone https://github.com/sonlamthaivn/bugzilla-fixer.git bugzilla-fixer
cd bugzilla-fixer
./setup.sh
```

Thiếu gì thì setup chỉ cách cài (ví dụ `brew install node`, `xcode-select --install`); cài xong chạy lại `./setup.sh`. Rồi chạy trợ lý:

- bấm đúp **start.command** trong Finder;
- hoặc `npm run app` trong terminal.

Trình duyệt tự mở `http://127.0.0.1:4870`. Đóng cửa sổ Terminal (hoặc Ctrl+C) để dừng trợ lý.

### Windows

Chưa có git thì cài trước: `winget install Git.Git`. Rồi trong PowerShell (hoặc Command Prompt):

```bat
git clone https://github.com/sonlamthaivn/bugzilla-fixer.git bugzilla-fixer
cd bugzilla-fixer
.\setup.cmd
```

Bấm đúp **setup.cmd** trong File Explorer cũng được. Thiếu gì thì setup chỉ lệnh cài bằng `winget` (ví dụ `winget install OpenJS.NodeJS.LTS`, `winget install Python.Python.3.13`); cài xong **mở cửa sổ mới** (để Windows nhận PATH mới) rồi chạy lại `.\setup.cmd`. Rồi chạy trợ lý:

- bấm đúp **start.cmd**;
- hoặc `npm run app`.

Trình duyệt tự mở `http://127.0.0.1:4870`. Đóng cửa sổ đen (hoặc Ctrl+C) để dừng trợ lý.

### Lần đầu mở

Đăng nhập Bugzilla, rồi ở trang **Cài đặt** bấm **+ Chọn thư mục…** để chọn thư mục chứa các repo game (hoặc chính một repo game). Hộp chọn thư mục là của máy bạn (Finder trên macOS, hộp thoại Windows); nếu không thấy nó hiện lên, xem sau cửa sổ trình duyệt. Mình gợi ý các repo git nằm ngay trong thư mục đó.

Bấm đúp start.command / start.cmd (hoặc `npm run app`) khi trợ lý đang chạy thì chỉ mở trang của nó, không chạy thêm bản thứ hai. `npm start` chạy trợ lý mà không mở trình duyệt.

### Tự chạy khi đăng nhập máy (không bắt buộc)

- **macOS**: `./setup.sh --autostart`. Trợ lý chạy nền mỗi khi bạn đăng nhập (log ở `data/server.log`). Bỏ bằng `./setup.sh --no-autostart`. Đổi bản Node.js (ví dụ qua nvm) thì chạy lại `--autostart`.
- **Windows**: `.\setup.cmd -Autostart`. Mỗi lần đăng nhập Windows, trợ lý chạy trong một cửa sổ thu nhỏ trên thanh tác vụ. Bỏ bằng `.\setup.cmd -NoAutostart` (trợ lý đang chạy vẫn chạy tới khi bạn đóng cửa sổ đó).

### Cập nhật

```bash
git pull
```

rồi khởi động lại trợ lý: đóng cửa sổ của nó và mở lại. Nếu trợ lý đang tự chạy nền: trên macOS chạy `launchctl kickstart -k gui/$(id -u)/local.bugzilla-fixer`; trên Windows đóng cửa sổ thu nhỏ của nó rồi chạy `.\setup.cmd -Autostart` (setup mở lại trợ lý khi nó chưa chạy). Nên khởi động lại lúc không có lượt nào đang chạy: lượt đang chạy sẽ dừng, bấm **Làm tiếp** để chạy nốt.

Lượt chạy, ảnh và cài đặt nằm trong `data/` và `config.json` của thư mục trợ lý; `git pull` không đụng tới chúng.

## Đăng nhập Bugzilla

Mỗi người dùng tài khoản Bugzilla của mình, trên Bugzilla của công ty (`http://bugzilla.hayhay.one:8888`). Lần đầu mở giao diện, bạn chỉ nhập **Tài khoản** và **Mật khẩu**, như khi đăng nhập trang Bugzilla. Đăng nhập xong mới có nút **+ Sửa bug mới** để dán link bug. Nút **Đập bug** thì chơi được ngay, chưa cần đăng nhập.

Mình kiểm tra tài khoản với Bugzilla rồi mới lưu. Đăng nhập không được thì mình báo lý do:

- **Sai tài khoản hoặc mật khẩu Bugzilla.** Bugzilla cố ý không nói sai cái nào, nên bạn xem lại cả hai. Mình chọn sẵn ô mật khẩu để bạn gõ lại; ô đó báo **Caps Lock đang bật** nếu bạn lỡ bật.
- **Còn N lần thử: sai tiếp thì Bugzilla khoá đăng nhập tài khoản này M phút.** Nếu không chắc mật khẩu, bạn đặt lại mật khẩu trên trang Bugzilla rồi hãy thử tiếp.
- **Bugzilla đang tạm khoá đăng nhập tài khoản này…, tới …** Bạn đợi tới giờ đó, hoặc đặt lại mật khẩu trên trang Bugzilla.
- **Tài khoản Bugzilla này đã bị vô hiệu hoá (lý do).** Bạn liên hệ người quản trị Bugzilla.
- **Không kết nối được tới Bugzilla ở …** Bạn kiểm tra mạng (hoặc VPN), thử mở trang Bugzilla trong trình duyệt.

Nếu bạn đã đăng xuất ở tab khác mà vẫn bấm **Bắt đầu sửa bug**, mình đưa bạn về trang đăng nhập; đăng nhập xong thì trả lại form như cũ.

Góc trên hiện tên bạn và server đang dùng; nút **Đăng xuất** xoá tài khoản khỏi máy. Khi mình đang tải bug hoặc cập nhật Bugzilla thì chưa đăng xuất được. Đổi mật khẩu Bugzilla thì bạn đăng xuất rồi đăng nhập lại. Dùng Bugzilla khác thì đặt `bugzillaUrl` trong `config.json` (xem *Tuỳ chỉnh*).

## Cách dùng

1. **Sửa bug mới**: dán link Bugzilla (một bug, nhiều bug mỗi dòng một link, hoặc link list/saved search), nhập tên dự án (gợi ý từ các repo git trong các thư mục ở trang **Cài đặt**, hoặc bấm **Chọn…** để chọn thẳng thư mục repo; để trống thì dùng repo đã gắn với product), thêm yêu cầu nếu muốn, chọn engine / model / effort, bấm **▶ Bắt đầu sửa bug**.
   - Danh sách model lấy thẳng từ CLI của từng engine, giống bộ chọn model trong VS Code, không tốn token: Claude Code (lệnh `initialize` của chế độ stream-json), Codex (`codex app-server`, `model/list`), Antigravity (`agy models`). Ô Effort chỉ hiện các mức model đó hỗ trợ (Antigravity ghi sẵn effort trong tên model).
   - **Mặc định** = model trong cấu hình của chính CLI (với Codex là `~/.codex/config.toml`). **Khác…** để gõ tên model tuỳ ý; **↻ tải lại** khi vừa cập nhật CLI.
2. Server tải bug bằng script của skill, rồi chạy agent trong repo game. Log hiện trực tiếp: bước, lệnh agent chạy, lỗi, chi phí.
3. Agent ghi quyết định cho từng bug. Với ô **Tự động chuyển trạng thái trên Bugzilla** (bật sẵn), bug **Đã sửa / Làm sau / Không phải lỗi** được chuyển trạng thái kèm comment ngay. Bỏ chọn ô này thì agent sửa xong sẽ **dừng lại** (trạng thái *Chờ bạn chuyển trạng thái*): bạn xem lại, sửa comment hoặc dán ảnh nếu cần, rồi bấm chuyển **từng bug** hoặc **Chuyển tất cả** khi muốn.
4. Bug **Cần xác nhận** hoặc **Cần thông tin** hiện trong mục *Cần bạn trả lời*. Câu hỏi của agent được tách thành từng dòng: bối cảnh, từng phương án (A, B…; phương án agent đề xuất có chữ cái nền xanh và nhãn *đề xuất*), cuối cùng là dòng **Đề xuất**. Với từng bug, chọn:
   - **Trả lời để mình sửa tiếp**: viết thông tin hoặc quyết định của bạn (dán ảnh được);
   - **Gửi NeedInfo cho tester** (bug cần thông tin): sửa câu hỏi, dán ảnh nếu muốn; bug chuyển RESOLVED NeedInfo kèm comment (ảnh thành tệp đính kèm trên Bugzilla);
   - **Để sau**: không đổi gì. Bug NeedInfo để sau nằm ở mục **NeedInfo chưa gửi**, luôn có nút **Gửi NeedInfo lên Bugzilla** (ở trang lượt và trang dự án).
5. Bấm **Gửi & sửa tiếp**: agent nối tiếp phiên cũ (không phải đọc lại từ đầu), sửa theo câu trả lời, rồi lặp lại bước 3–4 cho tới khi xong.

### Hết token giữa chừng: làm tiếp với model khác

Khi agent dừng giữa chừng (hết lượt dùng / token, quota, rate limit, giới hạn chi phí; hoặc lỗi, bị huỷ, server khởi động lại), lượt báo lý do (với Claude Code kèm giờ được dùng lại) và hiện khung **Làm tiếp với model khác**:

- Chọn engine / model / effort. Nếu là hết token, khung gợi ý sẵn một engine khác đã cài.
- Sửa **Lệnh cho agent (prompt)** (dán ảnh được); **Xem prompt đầy đủ sẽ gửi** để xem đúng nội dung agent nhận.
- Context được giữ theo cách tốt nhất có thể:
  - **cùng engine**: nối tiếp đúng phiên cũ, chỉ đổi model, nên agent nhớ toàn bộ hội thoại;
  - **engine từng chạy lượt này**: nối tiếp phiên cũ của nó, kèm lời báo agent kia đã làm gì;
  - **engine mới**: phiên mới nhận bàn giao: `digest.md`, tiến độ trong `plan.json`, code đã sửa (chưa commit) trong repo, câu trả lời của bạn, yêu cầu thêm và ghi chú cuối của agent trước.
- Quyết định của vòng bị dừng chưa được gửi lên Bugzilla; vòng làm tiếp hoàn tất rồi mới cập nhật như bình thường. Các vòng sau (trả lời câu hỏi) dùng engine / model mới.
- **Huỷ** rồi **Làm tiếp** ngay cũng được: trợ lý đợi agent cũ dừng hẳn rồi mới chạy vòng mới. Lúc đang cập nhật Bugzilla thì không huỷ được (nút Huỷ mờ đi), để không bug nào bị cập nhật dở dang.

Code sửa nằm trong working tree của repo game, không tự commit.

### Quyền của agent: hỏi bạn, tự bỏ qua, hoặc Toàn quyền

Agent sửa file và chạy lệnh trong repo game. Ô **Toàn quyền** ở trang Sửa bug mới (và trong khung Làm tiếp) quyết định agent được làm gì mà không cần hỏi. Ô này **bật sẵn**. Lượt nào bạn muốn agent hỏi trước thì bỏ chọn cho lượt đó; muốn mặc định tắt thì đặt `"fullAccess": false` trong `config.json`. **Chạy lại** giữ lựa chọn của lượt cũ.

**Tắt Toàn quyền.** Mỗi engine xử lý lệnh cần duyệt theo cách riêng:

| Engine | Lệnh cần duyệt thì sao |
|---|---|
| Claude Code | Agent **hỏi bạn ngay trên trang lượt**: khung **Agent xin phép** hiện nguyên văn lệnh (hoặc file, URL) kèm lý do. **Cho phép**: agent làm đúng việc đó, một lần. **Bỏ qua**: agent được báo là bạn bỏ qua, không thử lại, làm tiếp phần còn lại và ghi vào tóm tắt. Agent đứng chờ tới khi bạn bấm (hoặc Huỷ lượt); cột trái, trang tổng quan và cửa sổ game hiện "xin phép" để bạn không bỏ lỡ. |
| Codex | Chạy trong sandbox `workspace-write`: sửa được repo game và thư mục làm việc của lượt, không có mạng. Lệnh bị sandbox chặn thì chỉ lệnh đó lỗi, Codex tự làm tiếp, lượt không dừng. |
| Antigravity | agy chạy ngầm không hỏi được ai: lệnh cần duyệt bị từ chối và agy dừng cả lượt. Mình tự cho agent làm tiếp ngay trong phiên đó, dặn nó không chạy lại lệnh ấy, tối đa 3 lần mỗi vòng (`engines.antigravity.autoSkip`); nhật ký ghi "Agent bị chặn lệnh: … (lần 1/3)". Quá số lần đó thì lượt dừng và báo nguyên văn lệnh: bạn thêm allow rule (xem [Tuỳ chỉnh](#tuỳ-chỉnh)) hoặc bật Toàn quyền, rồi bấm **Làm tiếp**. |

Claude Code hỏi nhiều hay ít tuỳ `engines.claude.permissionMode`: với `auto` (mặc định), lệnh trong allow list chạy ngay, bộ phân loại an toàn của Claude tự cho qua việc an toàn và chỉ hỏi bạn việc nó không chắc, nên ít khi phải bấm; với `acceptEdits`, sửa file không hỏi, còn mọi lệnh ngoài allow list đều hỏi; với `manual`, hỏi cả việc sửa file. Không muốn bị hỏi thì đặt `engines.claude.ask: false`: việc cần duyệt bị từ chối luôn và agent làm tiếp mà không có nó.

**Bật Toàn quyền (mặc định).** Không sandbox, không hỏi gì: Claude Code chạy với `--dangerously-skip-permissions`, Codex với `--dangerously-bypass-approvals-and-sandbox` (có mạng, ghi được mọi nơi), Antigravity với `--dangerously-skip-permissions`. Agent đọc, sửa, xoá file và chạy lệnh trên máy bạn với quyền của bạn. Bug report là chữ người khác viết, và một bug report có chủ ý có thể dụ agent chạy lệnh lạ. Với repo hay nguồn bug bạn không chắc, hãy tắt ô này cho lượt đó. Lượt nào cũng nên xem kỹ `git diff` trước khi commit. Lượt có Toàn quyền được ghi rõ ở đầu trang lượt, trong danh sách lượt của dự án và trong nhật ký từng vòng.

Yêu cầu xin phép đang chờ bị bỏ khi bạn **Huỷ** lượt, khi vòng của agent kết thúc hoặc khi server khởi động lại.

### Quản lý theo dự án

Cột trái liệt kê các dự án, kèm số bug *chờ trả lời* (hỏi), *chờ chuyển trạng thái* (chuyển) và *NeedInfo chưa gửi* (NI). Trang một dự án gom mọi thứ của dự án đó:

- **Việc chờ bạn**: lượt đang chạy, lượt chờ trả lời, lượt chờ chuyển trạng thái.
- **NeedInfo chưa gửi** và **Đã gửi NeedInfo, chờ tester**.
- **Bug của dự án**: mỗi bug một dòng theo quyết định mới nhất qua các lượt, lọc theo Cần bạn / Đã sửa / Cần thông tin / …
- **Lượt chạy**: trạng thái, chi phí, dung lượng, nút giải phóng / xoá từng lượt.

### Nhiều lượt cùng lúc trong một dự án

Một dự án chạy được nhiều lượt cùng lúc, miễn là các lượt không làm cùng một bug:

- Lượt mới **bỏ qua các bug mà agent của lượt khác đang làm** (vòng đầu, vòng trả lời hay vòng làm tiếp) và chỉ làm các bug còn lại. Bug bị bỏ qua hiện dưới bảng bug, kèm link tới lượt đang sửa nó. Nếu mọi bug đều đang có lượt khác làm, lượt mới xong ngay và không tốn token.
- **Gửi & sửa tiếp** và **Làm tiếp** chỉ phải đợi khi bug của vòng đó đang được lượt khác làm; trợ lý báo rõ bug nào, lượt nào. Gửi NeedInfo hay chọn *Để sau* thì không phải đợi.
- Các agent sửa chung một working tree. Agent nào cũng được dặn chỉ sửa phần cho bug của mình, tự sửa tay khi cần hoàn tác (không `git checkout` / `restore` / `stash` / `reset`), và nếu check hỏng ở code mình không sửa thì báo lại chứ không sửa. Hai bug khác nhau mà phải sửa chung một file thì hai agent vẫn có thể giẫm chân nhau: khi đó nên đợi lượt trước xong rồi mới chạy lượt sau.

### Bug NeedInfo không bị sửa lại

Bug đã chốt **Cần thông tin** (chưa gửi, đã gửi hay để sau) được dự án ghi nhớ. Các lượt sau của cùng dự án **không đưa bug đó cho agent** (agent không đọc và không tốn token cho nó), chỉ hiện "đang giữ" kèm nút gửi NeedInfo, cho tới khi có thông tin mới:

- tester comment thêm hoặc đổi trạng thái bug trên Bugzilla (ví dụ reopen): lượt sau tự đưa bug cho agent và báo agent đọc comment mới;
- bạn trả lời bug đó cho agent;
- hoặc bạn bấm **Để mình xử lý lại ở lượt sau**.

### Dán ảnh

Các ô yêu cầu, trả lời và comment đều nhận ảnh: dán bằng **⌘V** (Windows: **Ctrl+V**) sau khi chụp màn hình, kéo thả, hoặc *chọn ảnh…*. Ảnh lớn được thu nhỏ (cạnh dài tối đa 1600px, dưới ~900 KB). Ảnh trong yêu cầu và câu trả lời được đưa cho agent xem; ảnh trong comment gửi tester được đính kèm lên bug Bugzilla. Đó là những tệp duy nhất được đính kèm: agent không tự đính kèm được gì (xem *An toàn*).

Bản nháp (comment đã sửa, ảnh đã dán) được giữ trong trình duyệt tới khi bug đã lên Bugzilla, nên nếu cập nhật Bugzilla bị lỗi, bạn chỉ cần bấm lại.

### Bộ nhớ

Phần lớn dung lượng là ảnh/video đính kèm tải từ Bugzilla và log chi tiết của agent (mỗi lượt vài MB đến vài chục MB). Trang tổng quan và trang dự án có:

- **Giải phóng**: xoá ảnh/video tải về và log chi tiết của các lượt đã xong; quyết định, comment, tóm tắt và bug NeedInfo đang giữ vẫn còn.
- **Xoá lượt cũ…**: xoá hẳn các lượt cũ hơn số ngày bạn nhập (bug NeedInfo đang giữ vẫn còn).
- Từng lượt cũng có nút **Giải phóng** và **Xoá lượt**.

Tự động: lượt đã xong quá 7 ngày được giải phóng, ảnh dán không dùng tới quá 7 ngày bị xoá (đổi ở mục `cleanup` trong `config.json`).

### Comment gửi tester

Agent chỉ viết phần nội dung: ngắn gọn, rõ ràng, đủ ý. Server ghép thêm một bộ lời có sẵn: câu chào gọi người tạo bug bằng tên (với bug đã sửa thì báo đã sửa), rồi một câu nhờ kiểm tra lại hoặc cảm ơn. Nhãn "Đã sửa: …" của agent được bỏ đi vì câu chào đã nói thay. Mỗi bug lấy một bộ theo số bug, nên các bug trong cùng lượt có lời khác nhau. Ví dụ:

```
Chào Linh, mình đã sửa lỗi này:
Popup Lose và các nút to hơn (popup x1.15, nút Replay và Next Battle x1.25).
Nhờ Linh kiểm tra lại giúp nhé.
```

Tên gọi của người tạo bug lấy theo thứ tự:

1. `testerNames` trong `config.json`, theo login Bugzilla hoặc phần trước "@": `"testerNames": { "tester01": "Lan", "qa.minh": "Minh" }`. Chắc nhất, và có dấu;
2. tên gọi trong tên thật (real name) của tài khoản Bugzilla: "Nguyễn Thị Linh" → Linh, "Linh Nguyen" → Linh;
3. không có tên (tài khoản chỉ có login như `tester01`): gọi "bạn".

Comment không dùng "anh", "chị", "em" vì trợ lý không biết người nhận là ai. Trong giao diện, ô comment hiện đúng câu sẽ đăng lên Bugzilla; sửa ở đó thì câu đã sửa được giữ nguyên, không ghép thêm. Các bộ lời (Đã sửa, Cần thông tin, Làm sau, Không phải lỗi, Trùng) nằm trong `server/voice.js`, sửa hoặc thêm thoải mái. Giữ chúng ngắn (skill từ chối comment dài quá 700 ký tự) và đừng nhắc tới build.

Bật / tắt cho từng lượt bằng ô **Thêm lời chào và cảm ơn trong comment gửi tester** trong form *Sửa bug mới*: bỏ chọn thì comment của lượt đó chỉ có nội dung (trang lượt ghi "comment chỉ có nội dung"). `"testerVoice": false` trong `config.json` chỉ đổi mặc định của ô này.

### Mini game đập bug

Trong lúc agent làm việc (lượt đang tải bug, sửa hoặc cập nhật Bugzilla), trang lượt có khung **Đập bug giải khuây** ngay dưới robot. Nút **Đập bug** trên thanh trên cùng mở cùng trò chơi đó trong một cửa sổ, ở trang nào cũng được.

- Bấm **▶ Bắt đầu**: một ván 30 giây, bug thò lên từ 9 cái hố; đập bằng chuột, chạm màn hình hoặc phím 1–9. Bug xanh +10, bug vàng +50, đập nhầm robot trợ lý -30; trúng 5 cú liền thì điểm nhân đôi. Càng về cuối bug lên càng nhanh và càng nhiều.
- Có tiếng 8-bit và nhạc nền (tạo bằng Web Audio, không có tệp âm thanh); nút loa để tắt / bật tiếng. Lựa chọn này và kỷ lục được lưu trong trình duyệt.
- Ván tự tạm dừng khi bạn chuyển tab, chuyển sang ứng dụng khác, đóng cửa sổ game hoặc rời trang; **Esc** cũng tạm dừng. Trang lượt cập nhật trực tiếp không làm gián đoạn ván; lượt xong giữa chừng thì khung game vẫn ở lại cho tới hết ván.
- Cửa sổ game có một dòng báo số dự án đang được sửa và số bug đang chờ bạn, kèm link **Xem ngay**.

## Tuỳ chỉnh

Trang **Cài đặt** ghi thư mục dự án vào `config.json` (không đưa lên git). Muốn đổi thêm cổng, model, effort, chế độ quyền của agent, giới hạn chi phí mỗi vòng (`maxBudgetUsd`), v.v. thì sửa `config.json`, lấy `config.example.json` làm mẫu, rồi khởi động lại.

- `bugzillaUrl` (mặc định `http://bugzilla.hayhay.one:8888`): Bugzilla mà trợ lý đăng nhập và nhận link bug. Đổi xong thì khởi động lại; trang đăng nhập hiện ra cho server mới (tài khoản được lưu riêng theo từng server).
- `fullAccess` (mặc định `true`): ô **Toàn quyền** bật sẵn khi tạo lượt. Đặt `false` để mặc định tắt (xem [Quyền của agent](#quyền-của-agent-hỏi-bạn-tự-bỏ-qua-hoặc-toàn-quyền)).
- **Claude Code**: `permissionMode: "auto"` (mặc định): lệnh trong danh sách cho phép chạy ngay, lệnh khác do bộ phân loại an toàn của Claude Code quyết định, việc nó để lại cho người duyệt thì hỏi bạn trên trang lượt (xem [Quyền của agent](#quyền-của-agent-hỏi-bạn-tự-bỏ-qua-hoặc-toàn-quyền)). Nếu agent hay hỏi một lệnh cần thiết, thêm rule vào `engines.claude.allow`, ví dụ `"allow": ["Bash(npm run build:*)"]`: rule này được cộng thêm vào danh sách mặc định (còn đặt `allowedTools` thì thay cả danh sách). Muốn chặt hơn thì đổi sang `acceptEdits` (mọi lệnh ngoài danh sách đều hỏi) hoặc `manual` (hỏi cả việc sửa file). `ask: false`: không hỏi gì, việc cần duyệt bị từ chối luôn.
- **Codex**: chạy `codex exec --json` với sandbox `workspace-write` (sửa được repo game và thư mục làm việc của lượt, không có mạng). Đổi bằng `engines.codex.sandbox`. Lệnh bị sandbox chặn chỉ lỗi lệnh đó, Codex làm tiếp. Codex chỉ báo số token, không báo chi phí USD.
- **Antigravity**: chạy `agy -p` ở chế độ `auto` (`engines.antigravity.mode`, cũng là mặc định của agy): agy tự duyệt việc sửa file và các lệnh an toàn, còn lệnh sắp ra khỏi sandbox của agy thì một agent khác soát xét trước, giống `permissionMode: "auto"` của Claude. Lệnh khớp allow rule chạy ngay, không qua soát xét: đó là các mục `Bash(...)` trong `allowedTools` đổi thành `command(...)`, cộng với `engines.antigravity.allow`. Lệnh nào agy vẫn đòi duyệt thì khi chạy ngầm sẽ bị từ chối và agy dừng cả lượt: mình tự cho agent làm tiếp trong phiên đó, bỏ qua lệnh ấy, tối đa `autoSkip` lần mỗi vòng (mặc định 3; 0 = dừng ngay), quá thì lượt dừng và báo "bị chặn lệnh" kèm nguyên văn lệnh. Nếu tin lệnh ấy, thêm rule vào `engines.antigravity.allow`, ví dụ `"allow": ["command(npm run build)"]` (cộng thêm vào danh sách mặc định, không thay nó), rồi bấm **Làm tiếp**. Muốn chặt hơn thì đặt `mode: "accept-edits"`: chỉ lệnh khớp allow rule mới chạy, và mọi lệnh trong chuỗi (`a && b | c`) đều phải khớp.
  - Chế độ auto do Google bật theo từng tài khoản. Với tài khoản chưa có auto, agy chạy chế độ default: app vẫn cho agent sửa file trong repo game và thư mục làm việc của lượt (rule `write_file`), nhưng chỉ chạy được lệnh trong allow list, và nhật ký lượt sẽ báo "chưa được Google bật chế độ auto". Log của agy cho từng lượt nằm ở `work/agy-<thời điểm>.log` trong thư mục của lượt, và bị xoá khi giải phóng lượt.
- Engine `mock`: agent giả để thử giao diện, không sửa code. Khi dùng mock với link thật, **bỏ chọn Tự động chuyển trạng thái** để không đổi trạng thái bug thật.
- `cleanup`: `compactAfterDays` (mặc định 7) giải phóng lượt đã xong sau số ngày đó; `deleteAfterDays` (mặc định 0 = không) xoá hẳn lượt cũ; `uploadsAfterDays` (mặc định 7) xoá ảnh dán không dùng tới. Đặt 0 để tắt từng quy tắc.

## An toàn

- Server chỉ nghe trên `127.0.0.1`: nó sửa repo trên máy và đăng comment lên Bugzilla bằng tài khoản của bạn. Nó cũng từ chối yêu cầu thay đổi đến từ trang web khác và yêu cầu mang tên host lạ, để một trang web bạn đang mở không thể tạo lượt hay cập nhật Bugzilla thay bạn. Mở giao diện bằng `http://127.0.0.1:4870` hoặc `http://localhost:4870`.
- Mật khẩu Bugzilla chỉ được lưu trong `~/.config/bugzilla-kit/config.json` (Windows: `%USERPROFILE%\.config\bugzilla-kit\config.json`), chỉ tài khoản máy của bạn đọc được. Lúc đăng nhập, mật khẩu đi từ trình duyệt qua server tới script của skill (qua stdin, không nằm trên dòng lệnh); server không lưu và không trả mật khẩu qua API.
- Mật khẩu không nằm trong URL nào: script đăng nhập bằng form của Bugzilla (mật khẩu ở trong thân request), rồi dùng phiên đăng nhập đó (token) cho các lệnh REST. Nhờ vậy log truy cập của server Bugzilla không ghi lại mật khẩu. Token được lưu cùng tài khoản; Bugzilla bỏ nó khi bạn đổi mật khẩu hoặc 30 ngày không dùng, lúc đó script tự đăng nhập lại. Đăng xuất thì token bị huỷ trên Bugzilla. Bugzilla của công ty chạy `http://` (không mã hoá), nên mật khẩu và token vẫn đi trên mạng ở dạng đọc được: tránh dùng qua Wi-Fi công cộng.
- Agent được dặn không tự cập nhật Bugzilla và không commit; việc cập nhật do server làm bằng script của skill.
- Mặc định mỗi lượt chạy với **Toàn quyền**: agent không hỏi gì, không có sandbox, và đọc, sửa, chạy lệnh trên máy bạn với quyền của bạn. Với repo hay nguồn bug bạn không chắc, hãy tắt ô này cho lượt đó. Khi tắt, việc Claude Code không chắc phải qua bạn duyệt, Codex chạy trong sandbox không có mạng, còn Antigravity bị chặn lệnh cần duyệt (xem [Quyền của agent](#quyền-của-agent-hỏi-bạn-tự-bỏ-qua-hoặc-toàn-quyền)). Lượt nào cũng nên xem kỹ `git diff` trước khi commit.
- Tệp đính kèm chỉ có thể là ảnh bạn dán cho bug đó. Nếu agent ghi tệp khác vào `plan.json` (ví dụ do một bug report dụ nó), server bỏ tệp đó và ghi lại trong nhật ký lượt, còn script chỉ gửi tệp nằm trong thư mục ảnh của lượt.
- Đừng đổi `host` trong `config.json` thành `0.0.0.0`: khi đó ai cùng mạng cũng dùng được tài khoản Bugzilla và agent trên máy bạn.

## Phát triển và giấy phép

- `npm run dev`: tự khởi động lại khi sửa code server. `npm test`: chạy test (không tốn token, không đụng Bugzilla). `python3 skill/bugzilla-bugfix/scripts/selftest.py` (Windows: `py -3 …`): test của skill với một Bugzilla giả. GitHub Actions chạy cả hai trên macOS, Windows và Linux mỗi lần push (`.github/workflows/test.yml`).
- `AGENTS.md` mô tả cấu trúc code, cho người và cho agent sửa trợ lý.
- Gặp lỗi hoặc muốn góp ý: mở issue, kèm vài dòng cuối trong cửa sổ chạy trợ lý (hoặc `data/server.log`). Đừng dán mật khẩu.
- Giấy phép MIT (xem `LICENSE`). Font VT323 và Press Start 2P theo giấy phép SIL Open Font License 1.1, văn bản giấy phép nằm cạnh font trong `public/fonts/`. Press Start 2P là file gốc của tác giả, không chỉnh sửa (giấy phép của nó giữ tên font cho bản gốc).
