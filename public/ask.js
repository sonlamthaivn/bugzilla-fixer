// The agent's questions (plan.json "question") as short lines instead of one paragraph. The context
// comes a sentence a line; the options ("(A) …", "A) …", "Phương án A: …", or "A. …" / "1. …" at a
// line start: two or more, labelled in order) as a list, each with its head (up to the first colon)
// in bold and its parts (cut at ";" and at sentence ends) under it; the recommendation ("Đề xuất: …")
// last, with the option it names marked. Only spaces, line breaks, option markers and the marks
// between parts give way to the layout: the words stay. Pure (no DOM): app.js renders it and
// test/ask.test.js checks it.

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// `code` and **bold**, as agents write them.
const inline = s => esc(s).replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");

// No lookbehind and no "d" flag (Safari before 16.4 cannot parse the one, 15 lacks the other): each
// pattern's first group is what comes before the marker, and the marker starts after it.
const HEAD_MAX = 120; // a longer text before the first colon is no head
const LABEL = "([A-Ha-h1-9])";
const WORDS = "(?:phương án|hướng|cách|lựa chọn|option)";
// At a line start, after a bullet if any: "(A)", "A)", "A.", "A:", "A -", "Phương án A:".
const OPTION_AT_LINE = new RegExp(`^([ \\t]*(?:[-*•][ \\t]+)?)(?:\\*\\*)?(?:\\(${LABEL}\\)|${LABEL}[).:]|${LABEL}[ \\t]+[-–]|${WORDS}[ \\t]+${LABEL}[ \\t]*[).:\\-–]?)(?:\\*\\*)?(?=\\s|$)`, "gimu");
// Inside a line: "(A)", "A)", "Phương án A:" (not "A.": "Đề xuất: A." names an option, it starts none).
const OPTION_IN_LINE = new RegExp(`([\\s:;,.])(?:\\*\\*)?(?:\\(${LABEL}\\)|${LABEL}\\)|${WORDS}[ \\t]+${LABEL}[ \\t]*[):\\-–])(?:\\*\\*)?(?=\\s)`, "giu");
// "Đề xuất: …", "Khuyến nghị: …", "Gợi ý của mình: …", "Mình đề xuất: …"…
const REC_COLON = /(^|[\s:;,.→>-])(?:\*\*)?(?:(?:mình|tôi|em)\s+)?(?:đề xuất|khuyến nghị|kiến nghị|gợi ý|recommend(?:ation|ed)?)(?:\s+(?:của\s+)?(?:mình|tôi|em))?\s*:(?:\*\*)?(?=\s|$)/giu;
// …or, at a sentence start, "Đề xuất A", "Đề xuất chọn …", "Nên chọn …" (a lower-case "nên chọn"
// inside a sentence is part of the question).
const REC_START = /(^|\n[ \t]*|[.!?]\s+|→\s*)(?:\*\*)?(?:Mình đề xuất|Mình chọn|Đề xuất|Khuyến nghị|Nên chọn)(?:\*\*)?(?=\s+(?:chọn|dùng|làm|giữ|theo|sửa|là|phương án|hướng|cách|\(?[A-H1-9]\)?(?![\p{L}\p{N}])))/gu;

// For each position: inside how many pairs of brackets or quotes it is. Only pairs count (a stray
// mark, or the ")" of "A)", changes nothing) and no pair spans a line break.
function depths(src) {
  const depth = new Array(src.length + 1).fill(0);
  let at = 0;
  for (const line of src.split("\n")) {
    const pairs = [];
    const open = { "(": [], "[": [], "“": [] };
    const shut = { ")": "(", "]": "[", "”": "“" };
    // A straight quote or a backtick pairs with the next one; with an odd count, the last is stray.
    const stray = ch => (line.split(ch).length % 2 === 0 ? line.lastIndexOf(ch) : -1);
    const lastQuote = stray('"'), lastTick = stray("`");
    let quote = -1, tick = -1;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === "`" && i !== lastTick) { if (tick < 0) tick = i; else { pairs.push([tick, i]); tick = -1; } continue; }
      if (tick >= 0) continue; // inside code nothing else counts
      if (c === '"' && i !== lastQuote) { if (quote < 0) quote = i; else { pairs.push([quote, i]); quote = -1; } continue; }
      if (open[c]) open[c].push(i);
      else if (shut[c] && open[shut[c]].length) pairs.push([open[shut[c]].pop(), i]);
    }
    for (const [a, b] of pairs) for (let i = a + 1; i <= b; i++) depth[at + i]++;
    at += line.length + 1;
  }
  return depth;
}

// A sentence ends at src[p] ("." "!" "?" "…") when a capital, a digit, a bracket or a quote comes
// after the spaces, and the word before is no abbreviation ("v.v.", "TP.HCM.", a single letter).
function endsSentence(src, p) {
  if (!/[.!?…]/.test(src[p] || "")) return false;
  let next = p + 1;
  while (/[ \t]/.test(src[next] || "")) next++;
  if (!/[\p{Lu}\p{N}"“(\[]/u.test(src[next] || "")) return false;
  let marks = p;
  while (marks > 0 && /[.!?…]/.test(src[marks - 1])) marks--;
  let word = marks;
  while (word > 0 && !/\s/.test(src[word - 1])) word--;
  const before = src.slice(word, marks);
  return !(src[p] === "." && marks === p && (before.length === 1 || before.includes(".")));
}

// A piece without the spaces around it, nor a bullet or an arrow left at its end by the next marker.
function trim(src, s, e) {
  while (s < e && /\s/.test(src[s])) s++;
  while (e > s && /[\s→•\-–—]/.test(src[e - 1])) e--;
  return [s, e];
}

// The [start, end) ranges of the pieces of src[s, e): cut at line breaks and, outside brackets and
// quotes, at sentence ends (and at "; " with semi).
function pieces(src, depth, s, e, semi) {
  const out = [];
  let from = s;
  const take = (to, next) => { out.push(trim(src, from, to)); from = next; };
  for (let i = s; i < e; i++) {
    if (src[i] === "\n") take(i, i + 1);
    else if (!depth[i] && /\s/.test(src[i]) && i > from) {
      if (semi && src[i - 1] === ";") take(i - 1, i + 1);
      else if (endsSentence(src, i - 1)) take(i, i + 1);
    }
  }
  take(e, e);
  return out.filter(([a, b]) => b > a);
}

// The first run of markers labelled in order (A, B, C… or 1, 2, 3…), two or more, that no
// recommendation interrupts.
function firstList(marks, recs) {
  let run = [];
  for (const m of marks) {
    const last = run[run.length - 1];
    if (last && recs.some(r => r.start > last.start && r.start < m.start)) {
      if (run.length > 1) break;
      run = [];
    }
    if (m.n === 0) {
      if (run.length > 1) break;
      run = [m];
    } else if (run.length && m.n === run.length) run.push(m);
  }
  return run.length > 1 ? run : null;
}

// The option the recommendation names: the first label standing alone ("A", "(A)"); for numbered
// options only "(2)", "phương án 2"… or the number alone, since a number in a sentence may be anything.
function named(text, labels) {
  const letters = labels.filter(l => /\D/.test(l));
  const m = letters.length
    ? new RegExp(`(?:^|[^\\p{L}\\p{N}])\\(?(${letters.join("|")})\\)?(?![\\p{L}\\p{N}])`, "u").exec(text)
    : new RegExp(`(?:${WORDS}|số)\\s+([1-9])|\\(([1-9])\\)|^([1-9])\\)?[.!]?$`, "iu").exec(text.trim());
  const label = m && (m[1] || m[2] || m[3]);
  return labels.includes(label) ? label : null;
}

// { intro: lines, options: [{ label, head, bold, details, rec, raw }], rec: { lead, lines } | null }
export function askParts(text) {
  const src = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  const depth = depths(src);
  const slice = ([a, b]) => src.slice(a, b);

  const recs = [...src.matchAll(REC_COLON), ...src.matchAll(REC_START)]
    .map(m => ({ start: m.index + m[1].length, end: m.index + m[0].length, lead: m[0].slice(m[1].length).replace(/\*\*/g, "").trim() }))
    .filter(r => !depth[r.start])
    .sort((a, b) => a.start - b.start);

  // Option markers by where the marker itself starts: one at a line start is found by both
  // patterns, and the line-start one (bullet included) is kept.
  const marks = new Map();
  for (const [m, atLine] of [...[...src.matchAll(OPTION_AT_LINE)].map(m => [m, true]), ...[...src.matchAll(OPTION_IN_LINE)].map(m => [m, false])]) {
    const at = m.index + m[1].length;
    const start = atLine ? m.index : at;
    if (depth[start] || (marks.has(at) && marks.get(at).start <= start)) continue;
    const label = m.slice(2).find(Boolean);
    const family = /\d/.test(label) ? "1" : label === label.toUpperCase() ? "A" : "a";
    const n = family === "1" ? Number(label) - 1 : label.toUpperCase().charCodeAt(0) - 65;
    marks.set(at, { start, end: m.index + m[0].length, label, family, n });
  }
  const sorted = [...marks.values()].sort((a, b) => a.start - b.start);
  const opts = ["A", "a", "1"].map(f => firstList(sorted.filter(m => m.family === f), recs))
    .filter(Boolean).sort((a, b) => a[0].start - b[0].start)[0] || [];

  const lastOpt = opts[opts.length - 1];
  const rec = recs.find(r => !lastOpt || r.start > lastOpt.start) || null;
  const end = rec ? rec.start : src.length;
  const intro = pieces(src, depth, 0, opts.length ? opts[0].start : end, false).map(slice);

  const options = opts.map((o, i) => {
    const stop = i + 1 < opts.length ? opts[i + 1].start : end;
    const parts = pieces(src, depth, o.end, stop, true);
    let head = "", bold = false;
    if (parts.length) {
      const [s, e] = parts.shift();
      let colon = -1;
      for (let j = s; j < Math.min(e - 1, s + HEAD_MAX); j++) if (src[j] === ":" && !depth[j] && /\s/.test(src[j + 1])) { colon = j; break; }
      if (colon > s) {
        head = src.slice(s, colon).trim();
        bold = true;
        const rest = trim(src, colon + 1, e);
        if (rest[1] > rest[0]) parts.unshift(rest);
      } else head = src.slice(s, e);
    }
    const raw = slice(trim(src, o.end, stop)).replace(/\s*\n\s*/g, " ");
    return { label: o.label, head, bold, details: parts.map(slice), rec: false, raw };
  });

  const recPart = rec && { lead: rec.lead, lines: pieces(src, depth, rec.end, src.length, false).map(slice) };
  if (recPart && options.length) {
    const label = named(recPart.lines.join(" "), options.map(o => o.label));
    for (const o of options) o.rec = o.label === label;
  }
  return { intro, options, rec: recPart };
}

// The question as HTML for the speech bubble (.ask-text in style.css).
export function askHtml(text) {
  const { intro, options, rec } = askParts(text);
  const line = s => `<p>${inline(s)}</p>`;
  // "Chọn hướng:" right before the options reads as their title.
  const lead = options.length && /:$/.test(intro[intro.length - 1] || "") ? intro.length - 1 : -1;
  const list = options.map(o => `<li${o.rec ? ' class="rec"' : ""}><span class="ask-key">${esc(o.label)}</span><div>`
    + (o.bold ? `<b>${inline(o.head)}</b>` : inline(o.head))
    + (o.rec ? ` <span class="ask-tag">đề xuất</span>` : "")
    + (o.details.length ? `<ul>${o.details.map(d => `<li>${inline(d)}</li>`).join("")}</ul>` : "")
    + "</div></li>").join("");
  return intro.map((s, i) => (i === lead ? `<p class="ask-lead">${inline(s)}</p>` : line(s))).join("")
    + (list ? `<ol class="ask-opts">${list}</ol>` : "")
    + (rec ? `<div class="ask-rec"><p><b>${esc(rec.lead)}</b> ${inline(rec.lines[0] || "")}</p>${rec.lines.slice(1).map(line).join("")}</div>` : "");
}

// The same lines as plain text, for the notes of the bug tables (white-space: pre-line): one an option.
export function askText(text) {
  const { intro, options, rec } = askParts(text);
  return [...intro, ...options.map(o => `${o.label}) ${o.raw}`), ...(rec ? [`${rec.lead} ${rec.lines.join(" ")}`.trim()] : [])].join("\n");
}
