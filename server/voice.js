// The voice of Bugzilla comments: a friendly assistant ("mình") writing to the tester who reported the
// bug, called by name ("Linh"), or "bạn" when the name is unknown. No honorific that assumes a gender,
// no compliments. The agent writes only the content (short, clear, complete); dress() puts a ready-made
// greeting before it (for a fix, saying it is fixed) and a thank-you or a request after it. The bug id
// picks the set, so a bug keeps its wording while the bugs of one run get different sets. {tên} is where
// the tester is named.
// Edit the sets freely: keep them short (the skill refuses comments over 700 characters), never mention
// builds (the skill's lint refuses that too), and never start a sentence with {tên} ("bạn" would need a
// capital).

export const SETS = {
  fixed: [
    ["Chào {tên}, mình đã sửa lỗi này:", "Nhờ {tên} kiểm tra lại giúp nhé."],
    ["Cảm ơn {tên} đã báo lỗi. Mình đã sửa xong:", "Nhờ {tên} kiểm tra lại giúp mình nhé."],
    ["Chào {tên}, lỗi này đã được sửa:", "Cảm ơn {tên} đã kiểm tra giúp."],
    ["Chào {tên}, mình đã khắc phục lỗi này:", "Còn chỗ nào chưa ổn thì {tên} cứ mở lại bug nhé."],
  ],
  needinfo: [
    ["Chào {tên}, mình chưa tái hiện được lỗi này, nhờ {tên} bổ sung giúp:", "Cảm ơn {tên} nhiều."],
    ["Chào {tên}, mình cần thêm thông tin để sửa lỗi này:", "Có thông tin là mình sửa ngay."],
    ["Cảm ơn {tên} đã báo lỗi. Để sửa được, mình cần thêm thông tin:", "Mình chờ phản hồi của {tên} nhé."],
  ],
  later: [
    ["Chào {tên}, lỗi này mình xin để lại xử lý sau:", "Cảm ơn {tên} đã thông cảm."],
    ["Cảm ơn {tên} đã báo lỗi. Mình ghi nhận và sẽ xử lý sau:", "Mình sẽ quay lại bug này."],
  ],
  wontfix: [
    ["Chào {tên}, mình đã xem kỹ, chỗ này đang chạy đúng thiết kế:", "Nếu {tên} thấy chưa ổn thì cứ mở lại bug nhé."],
    ["Cảm ơn {tên} đã báo. Mình kiểm tra thì đây không phải lỗi:", "Nếu thấy chưa hợp lý, {tên} cứ mở lại bug nhé."],
  ],
  duplicate: [
    ["Chào {tên}, lỗi này trùng với một bug khác:", "Mình theo dõi tiếp ở bug kia nhé."],
  ],
  comment: [
    ["Chào {tên},", "Cảm ơn {tên}."],
  ],
};

// The label the skill's comments start with ("Đã sửa: …"): the greeting already says it.
const LEAD = /^(đã sửa|đã fix|đã khắc phục|cần thêm thông tin|cần thông tin|để lại xử lý sau|để lại|làm sau|không phải lỗi|trùng)\s*[:：–-]\s*/iu;
const MAX = 690; // the skill's lint refuses comments over 700 characters
const SLOT = "{tên}";
export const NOBODY = "bạn"; // what a reporter without a known name is called

// A greeting as it reads in a comment, whatever the name: tells a dressed comment apart.
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAME = "[\\p{L}\\p{M}]+(?: [\\p{L}\\p{M}]+){0,3}";
const OPENERS = Object.values(SETS).flat().map(([opener]) =>
  new RegExp("^" + escape(opener).split(escape(SLOT)).join(NAME), "u"));
export const isDressed = text => OPENERS.some(re => re.test(String(text || "")));

const pick = (list, id, salt = 7) => list[[...String(id)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, salt) % list.length];

// The comment testers read for one decision; name = what to call the reporter ("Linh"), or "".
// Text that is empty, already dressed, or of an action without a set (ask, skip) comes back as it is.
export function dress(action, text, id, name = "") {
  const body = String(text || "").trim().replace(LEAD, "");
  const sets = SETS[action];
  if (!body || !sets || isDressed(text)) return String(text || "").trim();
  const lines = body[0].toUpperCase() + body.slice(1);
  const who = String(name || "").trim() || NOBODY;
  const [opener, closer] = pick(sets, id).map(s => s.split(SLOT).join(who));
  for (const parts of [[opener, lines, closer], [opener, lines]]) {
    const out = parts.join("\n");
    if (out.length <= MAX) return out;
  }
  return lines;
}

// Common Vietnamese family names, without marks: they tell "Nguyễn Thị Linh" (given name last) from
// "Linh Nguyen" (given name first).
const SURNAMES = new Set(("nguyen tran le pham hoang huynh phan vu vo dang bui do ho ngo duong ly dinh doan trinh truong "
  + "lam mai cao luong luu ha quach to thai chu kieu vuong trieu tang lai la ta").split(" "));
const fold = w => w.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
const NOT_NAMES = /^(ctv|qa|qc|tester|test|team|dev|bug|admin)$/i;

// The given name to call a reporter by, from their Bugzilla real name ("Nguyễn Thị Linh" -> "Linh",
// "Linh Nguyen" -> "Linh", "LinhNT" -> "Linh"); "" when it does not look like a name (a login).
export function givenName(realName) {
  const cleaned = String(realName || "")
    .replace(/\S+@\S+/g, " ").replace(/[([{][^)\]}]*[)\]}]/g, " ").split(/\s[-|–]\s|[,;/]/)[0];
  const words = cleaned.split(/\s+/).filter(w => /^[\p{L}\p{M}]+$/u.test(w) && !NOT_NAMES.test(w));
  if (!words.length) return "";
  let word;
  if (words.length === 1) {
    word = words[0];
    if (!/[\p{Lu}]/u.test(word) && /^[a-z]+$/.test(word)) return ""; // "lanpt": a login, not a name
    word = word.replace(/(?<=\p{Ll})\p{Lu}+$/u, ""); // "LinhNT" -> "Linh"
  } else {
    const firstIsFamily = SURNAMES.has(fold(words[0]));
    word = !firstIsFamily && SURNAMES.has(fold(words[words.length - 1])) ? words[0] : words[words.length - 1];
  }
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}
