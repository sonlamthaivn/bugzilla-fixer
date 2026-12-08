import test from "node:test";
import assert from "node:assert/strict";
import { dress, givenName, isDressed, NOBODY, SETS } from "../server/voice.js";

// The set whose greeting starts the comment, with {tên} read as the given name.
const opened = (sets, out, name) => sets.find(([o]) => out.split("\n")[0] === o.split("{tên}").join(name || NOBODY));

test("voice: the reporter is called by name around the content; the skill's label is dropped", () => {
  const out = dress("fixed", "Đã sửa: nút Replay to hơn (x1.25).", "101", "Linh");
  const [opener, closer] = opened(SETS.fixed, out, "Linh");
  const [, body, end] = out.split("\n");
  assert.ok(opener);
  assert.equal(body, "Nút Replay to hơn (x1.25).");
  assert.equal(end, closer.split("{tên}").join("Linh"));
  assert.ok(isDressed(out));
  assert.equal(dress("fixed", out, "101", "Linh"), out, "dressing twice changes nothing");
  assert.equal(dress("fixed", "Đã sửa: nút Replay to hơn (x1.25).", "101", "Linh"), out, "the bug id picks the set");
  const openers = new Set(["101", "102", "103", "104", "105", "106", "107"].map(id => dress("fixed", "x", id).split("\n")[0]));
  assert.ok(openers.size > 1, "bugs of one run get different sets");
  const unnamed = dress("fixed", "Đã sửa: x.", "101");
  assert.ok(opened(SETS.fixed, unnamed, ""), "no name: \"bạn\"");
  assert.match(unnamed, /\bbạn\b/);
  assert.ok(isDressed(dress("fixed", "x", "1", "Minh Châu")));
});

test("voice: no gendered honorific, no compliment, no servant words; a fix says it is fixed", () => {
  for (const [action, sets] of Object.entries(SETS)) {
    for (const [opener, closer] of sets) {
      assert.ok(opener.includes("{tên}"), `${action}: ${opener}`);
      assert.doesNotMatch(opener + closer, /(^|[^\p{L}])(chị|anh|em|cô|chú)(?=[^\p{L}]|$)/u, "no honorific that assumes a gender or an age");
      assert.doesNotMatch(opener + closer, /nô tì|đại nhân|bẩm|xinh|đẹp|dễ thương/iu);
      assert.doesNotMatch(opener + closer, /(^|[.:] )\{tên\}/u, "{tên} never starts a sentence");
      assert.doesNotMatch(opener + closer, /build/i, "the skill's lint refuses comments about builds");
      assert.match(opener, /[:,]$/);
    }
  }
  for (const [opener] of SETS.fixed) assert.match(opener, /đã (được )?(sửa|khắc phục)/);
});

test("voice: other actions use their own sets; questions and empty text stay as they are", () => {
  assert.ok(opened(SETS.needinfo, dress("needinfo", "Cần thêm thông tin: máy nào?", "1", "Hoa"), "Hoa"));
  assert.match(dress("needinfo", "Cần thêm thông tin: máy nào?", "1", "Hoa"), /\nMáy nào\?\n/);
  assert.ok(opened(SETS.later, dress("later", "Để lại xử lý sau: chờ art.", "1"), ""));
  assert.ok(opened(SETS.wontfix, dress("wontfix", "Không phải lỗi: đúng thiết kế.", "1"), ""));
  assert.equal(dress("ask", "Giữ hay bỏ?", "1", "Linh"), "Giữ hay bỏ?");
  assert.equal(dress("fixed", "  ", "1"), "");
});

test("voice: a long comment loses the closer, then the greeting, to stay under the skill's 700 characters", () => {
  // 630: every greeting still fits, no greeting and closer together do (the longest greeting is 41
  // characters with "Linh", the shortest greeting and closer 31 and 29).
  for (const id of ["1", "2", "3", "4", "5", "6", "7", "8"]) {
    const out = dress("fixed", "a".repeat(630), id, "Linh");
    assert.ok(out.length <= 700);
    assert.equal(out.split("\n").length, 2, "greeting and content only");
  }
  assert.equal(dress("fixed", "a".repeat(670), "1"), "A" + "a".repeat(669));
});

test("voice: the given name to call a reporter by, from their Bugzilla real name", () => {
  const cases = {
    "Nguyễn Thị Linh": "Linh", "Trần Thị Thu Hà (QA)": "Hà", "Linh Nguyen": "Linh", "Hoa Pham": "Hoa",
    "Tran Mai": "Mai", "LinhNT": "Linh", "LINH": "Linh", "Lê Minh Châu - Tester": "Châu",
    "tester01.ctv": "", "qatester": "", "qa0209.ctv@example.com": "", "": "",
  };
  for (const [real, name] of Object.entries(cases)) assert.equal(givenName(real), name, real);
});
