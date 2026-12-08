// Pixel art for the UI: sprites drawn from rows of characters (one character = one pixel, "." = empty),
// the animated robot scenes shown per run status, and confetti. Colours come from CSS (.p-<char>),
// so a sprite follows the theme. No dependencies.

// Robot, 16 x 21. k outline, w body, s shade, c screen, e eyes, o mouth, a antenna light, p/g chest lights.
const ROBOT = [
  ".......aa.......",
  ".......kk.......",
  "...kkkkkkkkkk...",
  "..kwwwwwwwwwwk..",
  "..kwkkkkkkkkwk..",
  "..kwkcccccckwk..",
  ".kkwkcecceckwkk.",
  ".kkwkcecceckwkk.",
  "..kwkccoocckwk..",
  "..kwkkkkkkkkwk..",
  "..kswwwwwwwwsk..",
  "...kkkkkkkkkk...",
  "......kssk......",
  "...kkkkkkkkkk...",
  ".kkkwwwwwwwwkkk.",
  ".kskwppwggwwksk.",
  ".kskwwwwwwwwksk.",
  ".kkksssssssskkk.",
  "...kkkkkkkkkk...",
  "....kk....kk....",
  "...kkkk..kkkk...",
];

// Rows 5-8 of the screen (the 6 pixels between the screen borders) for each mood.
const FACES = {
  normal: ["cccccc", "ceccec", "ceccec", "ccoocc"],
  happy: ["cccccc", "ceccec", "eceece", "cooooc"],
  think: ["ceccec", "ceccec", "cccccc", "cccooc"],
  error: ["eceece", "ceccec", "eceece", "ccoocc"],
  sleep: ["cccccc", "cccccc", "eeccee", "ccoocc"],
};

// Bug, 13 x 11. n antennae, l legs (both wiggle), w eyes, r shell, d spots.
const BUG = [
  "...n.....n...",
  "....n...n....",
  ".....kkk.....",
  "....kwkwk....",
  "l..kkkkkkk..l",
  ".lkrrrkrrrkl.",
  "l.krdrkrdrk.l",
  ".lkrrrkrrrkl.",
  "l.krrrkrrrk.l",
  "...krrkrrk...",
  "....kkkkk....",
];

// Hammer, 7 x 9. m metal, h handle.
const HAMMER = [
  "kkkkkkk",
  "kmmmmmk",
  "kmmmmsk",
  "kkkkkkk",
  "..khk..",
  "..khk..",
  "..khk..",
  "..khk..",
  "..kkk..",
];

// Envelope, 9 x 7.
const MAIL = [
  "kkkkkkkkk",
  "kwkwwwkwk",
  "kwwkwkwwk",
  "kwwwkwwwk",
  "kwwwwwwwk",
  "kwwwwwwwk",
  "kkkkkkkkk",
];

// Hole of the mini game (game.js), 24 x 9. c inside, y the ground's lip (theme floor colour).
const PIT = [
  "......kkkkkkkkkkkk......",
  "...kkkcccccccccccckkk...",
  ".kkcccccccccccccccccckk.",
  "kcccccccccccccccccccccck",
  "kcccccccccccccccccccccck",
  ".kkcccccccccccccccccckk.",
  ".yykkkcccccccccccckkkyy.",
  "...yyykkkkkkkkkkkkyyy...",
  "......yyyyyyyyyyyy......",
];

// Speaker, 10 x 8, drawn in the text colour: sound on, sound off.
const SPEAKER = [
  "...k......",
  "..kk...k..",
  "kkkk.k..k.",
  "kkkk..k.k.",
  "kkkk..k.k.",
  "kkkk.k..k.",
  "..kk...k..",
  "...k......",
];
const MUTED = [
  "...k......",
  "..kk......",
  "kkkk.k..k.",
  "kkkk..kk..",
  "kkkk..kk..",
  "kkkk.k..k.",
  "..kk......",
  "...k......",
];

// Pixels painted under another one, so an animated layer (blinking eyes) never leaves a hole.
const UNDER = { e: "c" };
// Layers drawn last, in this order.
const TOP = "oae";

const robotRows = mood => {
  const face = FACES[mood] || FACES.normal;
  return ROBOT.map((row, y) => (y >= 5 && y <= 8 ? row.slice(0, 5) + face[y - 5] + row.slice(11) : row));
};

// One <path> per colour, made of horizontal runs: a 16 x 21 sprite is a handful of elements.
export function sprite(rows, cls = "") {
  const width = Math.max(...rows.map(r => r.length));
  const runs = {};
  const add = (ch, x, y, n) => { (runs[ch] ||= []).push(`M${x} ${y}h${n}v1h-${n}z`); };
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      let n = 1;
      while (row[x + n] === ch) n++;
      if (ch !== ".") {
        if (UNDER[ch]) add(UNDER[ch], x, y, n);
        add(ch, x, y, n);
      }
      x += n;
    }
  });
  const order = Object.keys(runs).sort((a, b) => TOP.indexOf(a) - TOP.indexOf(b));
  return `<svg class="sprite ${cls}" viewBox="0 0 ${width} ${rows.length}" style="--w:${width};--h:${rows.length}" shape-rendering="crispEdges" aria-hidden="true">${
    order.map(ch => `<path class="p-${ch}" d="${runs[ch].join("")}"/>`).join("")}</svg>`;
}

export const robot = (mood = "normal", cls = "") => sprite(robotRows(mood), `robot ${cls}`);
export const robotHead = (mood = "normal") => sprite(robotRows(mood).slice(0, 12), "robot head");
export const bug = (cls = "") => sprite(BUG, `bug ${cls}`);
export const hammer = () => sprite(HAMMER, "hammer");
export const pit = () => sprite(PIT, "pit");
export const speaker = on => sprite(on ? SPEAKER : MUTED, "speaker");

// Scenes: what the robot is doing, per run status (and on the overview page).
const MOODS = { scan: "normal", fix: "normal", send: "happy", wait: "think", review: "think", done: "happy", fail: "error", sleep: "sleep", idle: "normal" };
const repeat = (n, html) => Array.from({ length: n }, (_, i) => html(i + 1)).join("");
const FX = {
  scan: repeat(3, i => `<i class="ring r${i}"></i>`),
  fix: `<b class="bonk">BỐP!</b>${repeat(4, i => `<i class="spark s${i}"></i>`)}`,
  wait: `<b class="bubble">?</b>`,
  review: `<b class="bubble">!</b>`,
  done: `<b class="bubble gg">Xong rồi!</b>${repeat(8, i => `<i class="conf c${i}"></i>`)}`,
  fail: repeat(3, i => `<i class="smoke m${i}"></i>`),
  sleep: repeat(3, i => `<b class="zzz z${i}">z</b>`),
};

export function scene(mode) {
  const props = {
    fix: `<span class="held">${sprite(HAMMER, "hammer")}</span>`,
    send: `<span class="mail">${sprite(MAIL, "envelope")}</span>`,
  };
  const withBug = ["scan", "fix", "wait", "review", "done", "idle"].includes(mode);
  return `<div class="scene scene-${mode}" aria-hidden="true"><div class="stage">
    <span class="bot">${robot(MOODS[mode] || "normal")}</span>
    ${props[mode] || ""}
    ${withBug ? `<span class="critter">${bug()}</span>` : ""}
    ${FX[mode] || ""}
  </div></div>`;
}

// Looping animations take animation-delay: var(--phase). Every re-render sets the phase from the
// document clock, so a loop carries on where it was instead of restarting. Loop lengths divide 4800 ms.
export const phase = () => `${-((document.timeline && document.timeline.currentTime) || performance.now()) % 4800}ms`;

const COLORS = ["#b6ff3b", "#ff5fd2", "#4de8ff", "#ffd23d", "#9b8cff", "#ff8a3d"];
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function layer() {
  let el = document.getElementById("fx");
  if (!el) {
    el = document.createElement("div");
    el.id = "fx";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
  }
  return el;
}

function particle(x, y, i) {
  const p = document.createElement("i");
  p.className = "px-bit";
  p.style.cssText = `left:${x}px;top:${y}px;background:${COLORS[i % COLORS.length]}`;
  layer().appendChild(p);
  return p;
}

// A pop of pixels from a point (a button that just did something).
export function burst(x, y, count = 18) {
  if (calm()) return;
  for (let i = 0; i < count; i++) {
    const p = particle(x, y, i);
    const angle = (i / count) * Math.PI * 2 + Math.random() * 0.4;
    const dist = 40 + Math.random() * 70;
    const dx = Math.cos(angle) * dist;
    const dy = Math.sin(angle) * dist - 30;
    p.animate([
      { transform: "translate(0, 0) scale(1)", opacity: 1 },
      { transform: `translate(${dx}px, ${dy}px) scale(1)`, opacity: 1, offset: 0.55 },
      { transform: `translate(${dx * 1.15}px, ${dy + 70}px) scale(.5)`, opacity: 0 },
    ], { duration: 350 + Math.random() * 150, easing: "steps(12)" }).onfinish = () => p.remove();
  }
}

export const burstFrom = el => {
  const r = el.getBoundingClientRect();
  return () => burst(r.left + r.width / 2, r.top + r.height / 2);
};

// Confetti over the whole window (a run just finished).
export function celebrate(count = 70) {
  if (calm()) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  for (let i = 0; i < count; i++) {
    const x = Math.random() * w;
    const p = particle(x, -12, i);
    const sway = (Math.random() - 0.5) * 160;
    p.animate([
      { transform: "translate(0, 0) rotate(0deg)", opacity: 1 },
      { transform: `translate(${sway}px, ${h * 0.6}px) rotate(180deg)`, opacity: 1, offset: 0.7 },
      { transform: `translate(${sway * 1.4}px, ${h + 30}px) rotate(320deg)`, opacity: 0.6 },
    ], { duration: 700 + Math.random() * 500, delay: Math.random() * 200, easing: "steps(24)", fill: "backwards" }).onfinish = () => p.remove();
  }
}
