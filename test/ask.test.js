// The layout of the agent's questions (public/ask.js): pure functions, no DOM.
import test from "node:test";
import assert from "node:assert/strict";
import { askParts, askHtml, askText } from "../public/ask.js";

// A question written as one paragraph, the way agents do (made up: no real bug).
const IPAD = "101 (iPad): Màn chính và màn chơi bị thu về cột giữa (tỉ lệ ~0,6, hai bên đen) vì iPad 4:3 vượt ngưỡng 0,75 của khung game, còn màn \"Đang tải...\" (khi vào thẳng màn chơi) phủ kín màn hình nên vùng hiển thị nhảy to/nhỏ. Chọn hướng: (A) cho màn \"Đang tải...\" chỉ phủ cột giữa như màn chính: sửa nhỏ, không đổi bố cục; ảnh splash vẫn kín màn trong chốc lát (có thể căn giữa nền đen nếu muốn). (B) cho màn chính và màn chơi dùng hết chiều rộng iPad (nới ngưỡng khung game): giao diện giãn ngang, phải kiểm tra lại bố cục mọi màn. Đề xuất: A.";

test("ask: one paragraph becomes the context a sentence a line, the options with their heads and parts, the recommendation", () => {
  const p = askParts(IPAD);
  assert.deepEqual(p.intro, [
    "101 (iPad): Màn chính và màn chơi bị thu về cột giữa (tỉ lệ ~0,6, hai bên đen) vì iPad 4:3 vượt ngưỡng 0,75 của khung game, còn màn \"Đang tải...\" (khi vào thẳng màn chơi) phủ kín màn hình nên vùng hiển thị nhảy to/nhỏ.",
    "Chọn hướng:",
  ]);
  assert.deepEqual(p.options.map(o => [o.label, o.head, o.bold, o.details, o.rec]), [
    ["A", "cho màn \"Đang tải...\" chỉ phủ cột giữa như màn chính", true,
      ["sửa nhỏ, không đổi bố cục", "ảnh splash vẫn kín màn trong chốc lát (có thể căn giữa nền đen nếu muốn)."], true],
    ["B", "cho màn chính và màn chơi dùng hết chiều rộng iPad (nới ngưỡng khung game)", true,
      ["giao diện giãn ngang, phải kiểm tra lại bố cục mọi màn."], false],
  ]);
  assert.deepEqual(p.rec, { lead: "Đề xuất:", lines: ["A."] });

  // The bug tables: plain lines, an option a line as written.
  assert.deepEqual(askText(IPAD).split("\n").slice(1), [
    "Chọn hướng:",
    "A) cho màn \"Đang tải...\" chỉ phủ cột giữa như màn chính: sửa nhỏ, không đổi bố cục; ảnh splash vẫn kín màn trong chốc lát (có thể căn giữa nền đen nếu muốn).",
    "B) cho màn chính và màn chơi dùng hết chiều rộng iPad (nới ngưỡng khung game): giao diện giãn ngang, phải kiểm tra lại bố cục mọi màn.",
    "Đề xuất: A.",
  ]);

  // The speech bubble.
  const html = askHtml(IPAD);
  assert.match(html, /^<p>101 \(iPad\): Màn chính .*nhảy to\/nhỏ\.<\/p><p class="ask-lead">Chọn hướng:<\/p><ol class="ask-opts">/);
  assert.match(html, /<li class="rec"><span class="ask-key">A<\/span><div><b>cho màn &quot;Đang tải\.\.\.&quot; chỉ phủ cột giữa như màn chính<\/b> <span class="ask-tag">đề xuất<\/span><ul><li>sửa nhỏ, không đổi bố cục<\/li><li>ảnh splash/);
  assert.match(html, /<li><span class="ask-key">B<\/span><div><b>cho màn chính và màn chơi/);
  assert.match(html, /<\/ol><div class="ask-rec"><p><b>Đề xuất:<\/b> A\.<\/p><\/div>$/);
});

test("ask: lines the agent wrote, bullets, numbered options and the option the recommendation names", () => {
  const lines = askParts("Home bị thu nhỏ trên iPad.\nA) Màn Loading chỉ phủ cột giữa: sửa nhỏ.\nB) Nới khung: phải kiểm tra mọi màn.\nĐề xuất: B vì đồng bộ hơn.");
  assert.deepEqual(lines.intro, ["Home bị thu nhỏ trên iPad."]);
  assert.deepEqual(lines.options.map(o => [o.label, o.head, o.details, o.rec]), [
    ["A", "Màn Loading chỉ phủ cột giữa", ["sửa nhỏ."], false],
    ["B", "Nới khung", ["phải kiểm tra mọi màn."], true],
  ]);

  // "Phương án A:" after a bullet; a head needs its colon before any ";" or sentence end.
  const bullets = askParts("Chọn:\n- Phương án A: giữ nguyên. Không sửa gì.\n- Phương án B: đổi `MAX_RATIO` trong `ScreenFit.ts`; ảnh hưởng web.\nMình đề xuất phương án A.");
  assert.deepEqual(bullets.intro, ["Chọn:"]);
  assert.deepEqual(bullets.options.map(o => [o.label, o.head, o.bold, o.details, o.rec]), [
    ["A", "giữ nguyên.", false, ["Không sửa gì."], true],
    ["B", "đổi `MAX_RATIO` trong `ScreenFit.ts`", false, ["ảnh hưởng web."], false],
  ]);
  assert.deepEqual(bullets.rec, { lead: "Mình đề xuất", lines: ["phương án A."] });
  assert.match(askHtml("Chọn:\n- Phương án A: giữ.\n- Phương án B: đổi `MAX_RATIO`.\nĐề xuất: A."), /<li><span class="ask-key">B<\/span><div>đổi <code>MAX_RATIO<\/code>\.<\/div><\/li>/);

  // Numbered at line starts; a number alone names an option, a number in a sentence does not.
  const numbered = askParts("Chọn một:\n1. Giữ nguyên\n2. Đổi khung: ảnh hưởng web\nĐề xuất: 2");
  assert.deepEqual(numbered.options.map(o => [o.label, o.head, o.rec]), [["1", "Giữ nguyên", false], ["2", "Đổi khung", true]]);
  assert.deepEqual(askParts("1) Giữ nguyên 2) Đổi khung. Đề xuất: sửa 2 màn.").options.map(o => o.rec), [false, false]);

  // Two numbered questions with lettered options inside: the list that starts first wins.
  const nested = askParts("1) Nút ở đâu: (A) Lobby (B) màn kết quả. 2) Màu: (A) đỏ (B) xanh.");
  assert.deepEqual(nested.options.map(o => [o.label, o.head, o.details]), [["1", "Nút ở đâu", ["(A) Lobby (B) màn kết quả."]], ["2", "Màu", ["(A) đỏ (B) xanh."]]]);
});

test("ask: what is not structure stays text", () => {
  // No options: the question and the recommendation.
  assert.deepEqual(askParts("Nút Classic hiện ở Lobby, màn kết quả hay cả hai? Đề xuất: chỉ Lobby."),
    { intro: ["Nút Classic hiện ở Lobby, màn kết quả hay cả hai?"], options: [], rec: { lead: "Đề xuất:", lines: ["chỉ Lobby."] } });
  // Markers inside quotes or brackets, a lone "(B)", abbreviations, decimals and "..." inside quotes.
  assert.deepEqual(askParts('Nút "(A) Nhảy" và (B) trên tay cầm lệch 0.5 px, v.v. Bấm "Đang tải... Xong" rồi (xem mục A) và B) mới lỗi.').intro,
    ['Nút "(A) Nhảy" và (B) trên tay cầm lệch 0.5 px, v.v. Bấm "Đang tải... Xong" rồi (xem mục A) và B) mới lỗi.']);
  // A lower-case "nên chọn" inside a sentence is part of the question; a marker after the
  // recommendation starts no option.
  const p = askParts("Không rõ nên chọn hướng nào: (A) giữ (B) bỏ. Đề xuất: (C) chưa có.");
  assert.deepEqual(p.intro, ["Không rõ nên chọn hướng nào:"]);
  assert.deepEqual(p.options.map(o => [o.label, o.head, o.rec]), [["A", "giữ", false], ["B", "bỏ.", false]]);
  assert.deepEqual(p.rec, { lead: "Đề xuất:", lines: ["(C) chưa có."] });
  // Empty, and one plain sentence.
  assert.deepEqual(askParts(""), { intro: [], options: [], rec: null });
  assert.equal(askHtml("Cần video tái hiện."), "<p>Cần video tái hiện.</p>");
  assert.equal(askText(" Một dòng.\r\n\r\nDòng hai. "), "Một dòng.\nDòng hai.");
});

test("ask: every word stays, and the HTML is escaped", () => {
  const words = s => s.replace(/[^\p{L}\p{N}]/gu, "");
  for (const text of [IPAD,
    "Home bị thu nhỏ trên iPad.\nA) Màn Loading: sửa nhỏ.\nB) Nới khung: kiểm tra mọi màn.\nĐề xuất: B.",
    "1) Nút ở đâu: (A) Lobby (B) màn kết quả. 2) Màu: (A) đỏ (B) xanh.",
    "Không rõ nên chọn hướng nào: (A) giữ (B) bỏ. Đề xuất: (C) chưa có.",
    "Tester báo lỗi trên iOS 17. Android ổn! Có cần sửa? Gợi ý của mình: chưa; đợi bản mới."]) {
    const p = askParts(text);
    const shown = [...p.intro, ...p.options.flatMap(o => [o.label, o.head, ...o.details]), ...(p.rec ? [p.rec.lead, ...p.rec.lines] : [])].join(" ");
    assert.equal(words(shown), words(text), text);
  }
  const html = askHtml('Sửa <img src=x onerror=alert(1)> trong `a<b>.ts`? Đề xuất: **giữ** "nút".');
  assert.ok(!html.includes("<img"), html);
  assert.match(html, /^<p>Sửa &lt;img src=x onerror=alert\(1\)&gt; trong <code>a&lt;b&gt;\.ts<\/code>\?<\/p><div class="ask-rec"><p><b>Đề xuất:<\/b> <b>giữ<\/b> &quot;nút&quot;\.<\/p><\/div>$/);
});
