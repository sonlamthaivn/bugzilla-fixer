// Mini game "Đập bug" (whack-a-bug) for the wait while the agent works: bugs pop out of nine holes and
// the user whacks them with the mouse, a finger or keys 1-9 for 30 seconds. There is one game in one
// DOM node, shown in the run page (#game-slot, while a run is active) or in a window opened from the
// top bar. The run page replaces its HTML on every update and the node moves with it, so nothing here
// waits for a CSS animation to finish: the frame loop draws critters, texts and the hammer from their
// age, and sprite loops follow --phase like the rest of the UI. Sounds are made with Web Audio (no files).
import { bug, robotHead, pit, hammer, speaker, burst, celebrate, phase } from "./pixel.js";

const ROUND = 30000; // ms per round
const COUNT = 1200; // "3 2 1" before a round and after a pause
const RISE = 110;
const FALL = 140;
const HURT = 240; // a whacked critter stays squashed this long
const SWING = 190; // hammer: down in 70 ms, held, back up by SWING
const POINTS = { bug: 10, gold: 50, robot: -30 };
const COMBO = 5; // hits in a row from which points count double
const TUNE = [0, null, 12, 0, null, 10, 12, 15, 0, null, 12, 0, 7, null, 10, 7]; // semitones over A3
const BEST_KEY = "bf-game-best";
const SOUND_KEY = "bf-game-sound";
const AWAY = `<div class="game-away">Bạn đang chơi trong cửa sổ đập bug.</div>`;

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lerp = (a, b, t) => a + (b - a) * t;
const stepped = (t, n) => Math.round(Math.min(1, Math.max(0, t)) * n) / n; // pixel-art motion: few frames
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
};
const fresh = () => ({ score: 0, combo: 0, hits: 0, golds: 0, oops: 0, misses: 0, escaped: 0 });

let root = null; // the game node, built on first use
const ui = {};
const holes = []; // { i, el, who, pop: { kind, age, stay, hurtAt } | null, and what is drawn: kind, hurt, y }
let state = "idle"; // idle | ready | playing | paused | over
let time = 0; // ms played this round
let countLeft = 0;
let nextSpawn = 0;
let lastHole = -1;
let stats = fresh();
let best = Number(store.get(BEST_KEY)) || 0;
let record = false;
let muted = store.get(SOUND_KEY) === "off";
let spot = { x: 0, y: 0 }; // where the hammer aims, in board pixels
let hover = false; // a mouse is over the board
let swungAt = -1e9;
let shown = {}; // values on screen, so the DOM is touched only when they change

// ---- the node ---------------------------------------------------------------------------------------

function build() {
  if (root) return root;
  root = document.createElement("div");
  root.className = "game";
  root.dataset.state = state;
  root.innerHTML = `
    <div class="game-hud">
      <div class="game-stat"><span>Điểm</span><b data-ui="score">0</b></div>
      <div class="game-stat"><span>Kỷ lục</span><b data-ui="best">0</b></div>
      <div class="game-clock" data-ui="clock"><span>Thời gian</span>
        <div class="game-time"><div class="game-bar"><i data-ui="bar"></i></div><b data-ui="time">30</b></div></div>
      <div class="game-combo" data-ui="combo"></div>
      <button type="button" class="game-sound" data-game="sound" data-ui="sound" aria-label="Âm thanh"></button>
    </div>
    <div class="game-board" data-ui="board">
      ${Array.from({ length: 9 }, (_, i) => `<div class="hole" data-i="${i}" data-kind="">
        <span class="key">${i + 1}</span>${pit()}
        <span class="pop"><span class="who">
          <span class="as-bug">${bug()}</span><span class="as-gold">${bug("gold")}</span>
          <span class="as-robot">${robotHead("happy")}</span><span class="as-hurt">${robotHead("error")}</span>
        </span></span>
      </div>`).join("")}
      <span class="mallet" data-ui="mallet" hidden>${hammer()}</span>
      <b class="game-flash" data-ui="flash" hidden></b>
      <div class="game-screen" data-ui="screen"></div>
    </div>`;
  for (const el of root.querySelectorAll("[data-ui]")) ui[el.dataset.ui] = el;
  root.querySelectorAll(".hole").forEach((el, i) => { holes[i] = { i, el, who: el.querySelector(".who"), pop: null, kind: "", hurt: false, y: 0 }; });
  ui.board.addEventListener("pointerdown", onPointerDown);
  ui.board.addEventListener("pointermove", event => {
    aim(event);
    if (event.pointerType === "mouse") hover = true;
    if (state === "playing") drawMallet(performance.now());
  });
  ui.board.addEventListener("pointerleave", () => { hover = false; drawMallet(performance.now()); });
  root.addEventListener("click", event => {
    const action = (event.target.closest("[data-game]") || {}).dataset?.game;
    if (action === "start") start();
    else if (action === "resume") resume();
    else if (action === "sound") toggleSound();
  });
  soundButton();
  screen();
  hud();
  return root;
}

// The run page puts the game in its slot after each render (app.js). While the window is open the game
// stays there and the slot says so.
export function mountGame(slot) {
  if (!slot) return;
  if (win && !win.hidden) { slot.innerHTML = AWAY; return; }
  build();
  root.style.setProperty("--phase", phase()); // sprite loops go on where they were
  slot.replaceChildren(root);
}

// A round is under way (a run page keeps showing the game for it, even once the run is over).
export const gamePlaying = () => state === "ready" || state === "playing";

// ---- rounds -----------------------------------------------------------------------------------------

function setState(next) {
  state = next;
  root.dataset.state = next;
  screen();
  hud();
}

function start() {
  stats = fresh();
  time = 0;
  record = false;
  lastHole = -1;
  nextSpawn = 400;
  for (const h of holes) h.pop = null;
  countdown();
}

function countdown() {
  unlock();
  countLeft = COUNT;
  setState("ready");
  kick();
}

function begin() {
  setState("playing");
  flash("ĐẬP!");
  sfx("go");
  music(true);
}

function pause() {
  if (state !== "ready" && state !== "playing") return;
  music(false);
  setState("paused");
  focusScreen();
}

function resume() {
  if (state === "paused") countdown();
}

function finish() {
  time = ROUND;
  for (const h of holes) h.pop = null;
  music(false);
  record = stats.score > best;
  if (record) { best = stats.score; store.set(BEST_KEY, String(best)); }
  setState("over");
  sfx(record ? "record" : "end");
  if (record) celebrate();
  focusScreen();
}

function update(dt) {
  time += dt;
  const progress = Math.min(1, time / ROUND);
  for (const h of holes) {
    const pop = h.pop;
    if (!pop) continue;
    pop.age += dt;
    if (pop.hurtAt != null) {
      if (pop.age - pop.hurtAt >= HURT) h.pop = null;
    } else if (pop.age >= RISE + pop.stay + FALL) {
      h.pop = null;
      if (pop.kind !== "robot") { stats.escaped++; stats.combo = 0; hud(); }
    }
  }
  // Faster and more at once as the round goes on: one critter at a time, then two, then three.
  nextSpawn -= dt;
  if (nextSpawn <= 0 && holes.filter(h => h.pop).length < Math.min(3, 1 + Math.floor(progress * 3))) {
    spawn(progress);
    nextSpawn = lerp(880, 380, progress) * (0.75 + Math.random() * 0.5);
  }
  const secs = Math.ceil((ROUND - time) / 1000);
  if (shown.secs !== secs) {
    if (shown.secs != null && secs <= 5 && secs > 0) sfx("tick");
    shown.secs = secs;
  }
  clock();
  if (time >= ROUND) finish();
}

function spawn(progress) {
  const free = holes.filter(h => !h.pop && h.i !== lastHole);
  if (!free.length) return;
  const h = free[Math.floor(Math.random() * free.length)];
  const r = Math.random();
  // A gold bug now and then; the robot assistant peeks out too after the first seconds, and must not be whacked.
  const kind = r < 0.08 ? "gold" : time > 3000 && r < 0.22 ? "robot" : "bug";
  const stay = lerp(1000, 520, progress) * (kind === "gold" ? 0.7 : kind === "robot" ? 1.15 : 1);
  h.pop = { kind, age: 0, stay, hurtAt: null };
  lastHole = h.i;
  if (kind === "gold") sfx("gleam");
}

function heightOf(pop) {
  if (pop.hurtAt != null) return 1;
  if (pop.age < RISE) return pop.age / RISE;
  if (pop.age < RISE + pop.stay) return 1;
  return Math.max(0, 1 - (pop.age - RISE - pop.stay) / FALL);
}

function whack(i) {
  if (state !== "playing") return;
  const h = holes[i];
  const pop = h.pop;
  if (!pop || pop.hurtAt != null || heightOf(pop) < 0.34) {
    stats.misses++;
    stats.combo = 0;
    sfx("miss");
    hud();
    return;
  }
  pop.hurtAt = pop.age;
  if (pop.kind === "robot") {
    stats.oops++;
    stats.combo = 0;
    stats.score = Math.max(0, stats.score + POINTS.robot);
    float(h, `Á! ${POINTS.robot}`, "bad");
    sfx("oops");
  } else {
    stats.hits++;
    stats.combo++;
    if (pop.kind === "gold") stats.golds++;
    const double = stats.combo >= COMBO;
    const points = POINTS[pop.kind] * (double ? 2 : 1);
    stats.score += points;
    float(h, `+${points}`, pop.kind === "gold" ? "gold" : double ? "x2" : "");
    sfx(pop.kind === "gold" ? "gold" : "hit");
    if (stats.combo === COMBO) { flash("COMBO x2!"); sfx("combo"); }
    const r = h.who.getBoundingClientRect();
    burst(r.left + r.width / 2, r.top + r.height / 2, pop.kind === "gold" ? 16 : 8);
  }
  hud();
}

// ---- input ------------------------------------------------------------------------------------------

function aim(event) {
  const r = ui.board.getBoundingClientRect();
  spot = { x: event.clientX - r.left, y: event.clientY - r.top };
}

function swing() {
  swungAt = performance.now();
  kick();
}

function onPointerDown(event) {
  if (state !== "playing" || event.button > 0) return;
  event.preventDefault();
  unlock();
  aim(event);
  swing();
  const hole = event.target.closest(".hole");
  if (hole) whack(Number(hole.dataset.i));
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && win && !win.hidden) { event.preventDefault(); closeGame(); return; }
  if (!root || !root.isConnected || event.ctrlKey || event.metaKey || event.altKey) return;
  const t = event.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (event.key === "Escape") { pause(); return; }
  if (state !== "playing" || event.repeat || !/^[1-9]$/.test(event.key)) return;
  event.preventDefault();
  const h = holes[Number(event.key) - 1];
  spot = { x: h.el.offsetLeft + h.el.offsetWidth / 2, y: h.el.offsetTop + h.el.offsetHeight * 0.45 };
  unlock();
  swing();
  whack(h.i);
});
// The user looked away (another tab or app): the round waits.
document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });
window.addEventListener("blur", pause);

// ---- drawing ----------------------------------------------------------------------------------------

let raf = 0;
let last = 0;

function kick() {
  if (raf || !root) return;
  last = performance.now();
  raf = requestAnimationFrame(frame);
}

function frame(now) {
  raf = 0;
  const dt = Math.max(0, Math.min(64, now - last)); // a long stall does not skip the round ahead
  last = now;
  if (gamePlaying() && !root.isConnected) pause(); // the page moved on without the game
  if (state === "ready") {
    countLeft -= dt;
    if (countLeft <= 0) begin();
    else drawCount();
  } else if (state === "playing") {
    update(dt);
  }
  drawEffects(now);
  drawHoles();
  drawMallet(now);
  // !raf: something in this frame (the round's start) already booked the next one
  if (!raf && (gamePlaying() || effects.size || now - swungAt < SWING)) raf = requestAnimationFrame(frame);
}

function drawCount() {
  const el = ui.screen.querySelector(".game-count");
  if (!el) return;
  const third = COUNT / 3;
  const n = Math.ceil(countLeft / third);
  if (shown.count !== n) { shown.count = n; el.textContent = n; sfx("count"); }
  const t = ((COUNT - countLeft) % third) / third; // each digit pops in, then sits
  el.style.transform = `scale(${t < 0.3 ? lerp(1.6, 1, stepped(t / 0.3, 3)) : 1})`;
}

function drawHoles() {
  for (const h of holes) {
    const pop = h.pop;
    const kind = pop ? pop.kind : "";
    const hurt = Boolean(pop && pop.hurtAt != null);
    const y = pop ? stepped(heightOf(pop), 6) : 0;
    if (h.kind !== kind) { h.kind = kind; h.el.dataset.kind = kind; }
    if (h.hurt !== hurt) { h.hurt = hurt; h.el.classList.toggle("hurt", hurt); }
    if (h.y !== y) { h.y = y; h.who.style.transform = `translateY(${Math.round((1 - y) * 100)}%)`; }
  }
}

// The hammer follows the mouse while a round is on, and swings down on a whack (touch: only then).
function drawMallet(now) {
  const age = Math.max(0, now - swungAt);
  const show = state === "playing" && (hover || age < SWING);
  if (ui.mallet.hidden === show) ui.mallet.hidden = !show;
  if (!show) return;
  const angle = age >= SWING ? 25
    : age < 70 ? lerp(25, -65, stepped(age / 70, 3))
      : age < 130 ? -65 : lerp(-65, 25, stepped((age - 130) / (SWING - 130), 3));
  ui.mallet.style.transform = `translate(${Math.round(spot.x)}px, ${Math.round(spot.y)}px) rotate(${angle}deg)`;
}

// Short effects (a score rising from a hole, a big word over the board), drawn from their age.
const effects = new Set();

function effect(el, life, draw, done) {
  const fx = { el, life, draw, done, born: performance.now() };
  effects.add(fx);
  draw(el, 0);
  kick();
  return fx;
}

function drawEffects(now) {
  for (const fx of effects) {
    const t = Math.max(0, now - fx.born) / fx.life;
    if (t < 1) { fx.draw(fx.el, t); continue; }
    effects.delete(fx);
    if (fx.done) fx.done();
  }
}

function float(h, text, cls) {
  const el = document.createElement("b");
  el.className = `game-float ${cls}`;
  el.textContent = text;
  el.style.left = `${h.el.offsetLeft + h.el.offsetWidth / 2}px`;
  el.style.top = `${h.el.offsetTop + 2}px`;
  ui.board.appendChild(el);
  effect(el, 650, (node, t) => {
    node.style.transform = `translate(-50%, ${-Math.round(t * 8) * 4}px)`;
    node.style.opacity = String(t < 0.6 ? 1 : 1 - stepped((t - 0.6) / 0.4, 3));
  }, () => el.remove());
}

let flashFx = null;
function flash(text) {
  if (flashFx) effects.delete(flashFx);
  const el = ui.flash;
  el.textContent = text;
  el.hidden = false;
  flashFx = effect(el, 650, (node, t) => {
    node.style.transform = `translate(-50%, -50%) scale(${t < 0.2 ? lerp(1.8, 1, stepped(t / 0.2, 3)) : 1})`;
    node.style.opacity = String(t < 0.7 ? 1 : 1 - stepped((t - 0.7) / 0.3, 2));
  }, () => { el.hidden = true; flashFx = null; });
}

function put(key, value) {
  if (shown[key] === value) return;
  shown[key] = value;
  ui[key].textContent = value;
}

function hud() {
  if (!root) return;
  put("score", stats.score);
  put("best", best);
  put("combo", stats.combo >= 2 ? `Chuỗi ${stats.combo}${stats.combo >= COMBO ? " · x2" : ""}` : "");
  ui.combo.classList.toggle("hot", stats.combo >= COMBO);
  clock();
}

function clock() {
  const left = state === "idle" ? ROUND : Math.max(0, ROUND - time);
  put("time", Math.ceil(left / 1000));
  const width = `${Math.round((left / ROUND) * 50) * 2}%`;
  if (shown.width !== width) { shown.width = width; ui.bar.style.width = width; }
  ui.clock.classList.toggle("low", state === "playing" && left <= 5000);
}

function verdict(r) {
  if (!r.score) return "Bug chạy thoát cả rồi… làm ván nữa nhé?";
  if (r.score < 150) return "Mới khởi động tay thôi, ván sau sẽ khác!";
  if (r.score < 400) return "Tay nhanh thật, bug bắt đầu sợ rồi!";
  if (r.score < 700) return "Bug nghe danh bạn là chạy mất dép!";
  return "Thần đập bug đây rồi! Trợ lý xin bái phục!";
}

// The layer over the board: how to play, the countdown, the pause, the results.
function screen() {
  const el = ui.screen;
  el.hidden = state === "playing";
  shown.count = null;
  if (state === "idle") {
    el.innerHTML = `
      <div class="game-title">Đập bug</div>
      <p class="game-lead">Bug thò đầu lên là đập ngay!</p>
      <ul class="game-rules">
        <li>${bug()}<b>+10</b></li>
        <li>${bug("gold")}<b>+50</b></li>
        <li>${robotHead("happy")}<b>-30</b><small>đừng đập trợ lý!</small></li>
      </ul>
      <p class="game-hint">30 giây · trúng ${COMBO} cú liền: điểm x2 · phím 1–9 · Esc: tạm dừng</p>
      <div class="actions"><button type="button" class="button cta" data-game="start">▶ Bắt đầu</button></div>`;
  } else if (state === "ready") {
    el.innerHTML = `<b class="game-count"></b>`;
  } else if (state === "paused") {
    el.innerHTML = `
      <div class="game-title">Tạm dừng</div>
      <p class="game-lead">Nghỉ tay một lát. Còn ${Math.ceil((ROUND - time) / 1000)} giây.</p>
      <div class="actions"><button type="button" class="button cta" data-game="resume">▶ Chơi tiếp</button>
        <button type="button" class="button ghost" data-game="start">Chơi lại từ đầu</button></div>`;
  } else if (state === "over") {
    const r = stats;
    el.innerHTML = `
      <div class="game-title">Hết giờ!</div>
      <div class="game-final"><b>${r.score}</b>điểm</div>
      ${record ? `<div class="game-record">Kỷ lục mới!</div>` : `<p class="game-hint">Kỷ lục: ${best}</p>`}
      <p class="game-lead">${esc(verdict(r))}</p>
      <p class="game-hint">Trúng ${r.hits} bug${r.golds ? ` (${r.golds} bug vàng)` : ""} · trượt ${r.misses} · sổng ${r.escaped}${r.oops ? ` · đập nhầm trợ lý ${r.oops} lần` : ""}</p>
      <div class="actions"><button type="button" class="button cta" data-game="start">▶ Chơi lại</button></div>`;
  } else {
    el.innerHTML = "";
  }
}

// Enter on the keyboard replays: the screen's button takes the focus, unless the focus is elsewhere.
function focusScreen() {
  const button = ui.screen.querySelector("button");
  const active = document.activeElement;
  if (button && root.isConnected && (!active || active === document.body || root.contains(active))) button.focus({ preventScroll: true });
}

// ---- sound: 8-bit beeps from oscillators and noise --------------------------------------------------

let audio = null;
let master = null;
let noiseBuffer = null;

// Browsers start audio only from a click or a key: called from those.
function unlock() {
  if (muted) return;
  try {
    if (!audio) {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return;
      audio = new Context();
      master = audio.createGain();
      master.gain.value = 0.5;
      master.connect(audio.destination);
    }
    if (audio.state === "suspended") {
      const resumed = audio.resume();
      if (resumed && resumed.catch) resumed.catch(() => {});
    }
  } catch {
    audio = null;
  }
}

function tone(freq, { to = freq, type = "square", dur = 0.1, vol = 0.1, delay = 0 } = {}) {
  const t = audio.currentTime + delay;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (to !== freq) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
  gain.gain.setValueAtTime(vol, t);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain);
  gain.connect(master);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

function noise({ filter = "lowpass", freq = 1000, dur = 0.06, vol = 0.2, delay = 0 } = {}) {
  if (!noiseBuffer) {
    noiseBuffer = audio.createBuffer(1, Math.floor(audio.sampleRate * 0.5), audio.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  const t = audio.currentTime + delay;
  const src = audio.createBufferSource();
  const band = audio.createBiquadFilter();
  const gain = audio.createGain();
  src.buffer = noiseBuffer;
  band.type = filter;
  band.frequency.value = freq;
  gain.gain.setValueAtTime(vol, t);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(band);
  band.connect(gain);
  gain.connect(master);
  src.start(t);
  src.stop(t + dur + 0.02);
}

const notes = (freqs, gap, options) => freqs.forEach((f, i) => tone(f, { ...options, delay: i * gap }));
const SOUNDS = {
  hit: () => { noise({ freq: 1100, vol: 0.32, dur: 0.07 }); tone(440, { to: 150, dur: 0.1, vol: 0.1 }); }, // bốp
  gold: () => { noise({ freq: 1100, vol: 0.28, dur: 0.06 }); tone(988, { dur: 0.07, vol: 0.08 }); tone(1319, { dur: 0.18, vol: 0.08, delay: 0.07 }); },
  oops: () => { tone(330, { to: 80, type: "sawtooth", dur: 0.3, vol: 0.1 }); noise({ freq: 500, vol: 0.25, dur: 0.12 }); },
  miss: () => noise({ freq: 420, vol: 0.2, dur: 0.05 }),
  gleam: () => notes([1568, 2093], 0.06, { type: "triangle", dur: 0.08, vol: 0.06 }),
  count: () => tone(523, { dur: 0.09, vol: 0.08 }),
  go: () => { tone(784, { dur: 0.08, vol: 0.09 }); tone(1047, { dur: 0.22, vol: 0.09, delay: 0.08 }); },
  tick: () => tone(1175, { type: "triangle", dur: 0.05, vol: 0.08 }),
  combo: () => notes([659, 784, 988, 1319], 0.05, { dur: 0.07, vol: 0.06 }),
  end: () => notes([784, 659, 523, 392], 0.12, { type: "triangle", dur: 0.14, vol: 0.14 }),
  record: () => notes([523, 659, 784, 1047, 784, 1047], 0.1, { dur: 0.12, vol: 0.08 }),
};

function sfx(name) {
  if (muted || !audio) return;
  try { SOUNDS[name](); } catch { /* sound is a nicety */ }
}

// A little bass line under the round, faster in the last 5 seconds. Notes are booked ahead on the
// audio clock, so timer jitter does not show.
let beat = null;

function music(on) {
  if (beat) { clearInterval(beat.timer); beat = null; }
  if (!on || muted || !audio) return;
  beat = { next: audio.currentTime + 0.05, step: 0, timer: setInterval(playAhead, 25) };
  playAhead();
}

function playAhead() {
  if (!beat || !audio) return;
  const gap = ROUND - time <= 5000 ? 0.15 : 0.19;
  if (beat.next < audio.currentTime) beat.next = audio.currentTime + 0.02; // after a stall, no pile-up
  try {
    while (beat.next < audio.currentTime + 0.12) {
      const delay = beat.next - audio.currentTime;
      const n = TUNE[beat.step % TUNE.length];
      if (n != null) tone(220 * 2 ** (n / 12), { dur: gap * 0.8, vol: 0.035, delay });
      if (beat.step % 2 === 0) noise({ filter: "highpass", freq: 7000, dur: 0.03, vol: 0.05, delay });
      beat.next += gap;
      beat.step++;
    }
  } catch { music(false); }
}

function soundButton() {
  ui.sound.innerHTML = speaker(!muted);
  ui.sound.title = muted ? "Bật tiếng" : "Tắt tiếng";
  ui.sound.setAttribute("aria-pressed", String(!muted));
}

function toggleSound() {
  muted = !muted;
  store.set(SOUND_KEY, muted ? "off" : "on");
  soundButton();
  if (muted) { music(false); return; }
  unlock();
  sfx("count");
  if (state === "playing") music(true);
}

// ---- the window (top bar button) ----------------------------------------------------------------

let win = null;
let opener = null;
let note = {};

function windowEl() {
  if (win) return win;
  win = document.createElement("div");
  win.className = "game-window";
  win.hidden = true;
  win.innerHTML = `<div class="game-backdrop" data-close></div>
    <section class="game-box panel" role="dialog" aria-modal="true" aria-labelledby="game-box-title">
      <div class="game-box-head"><h3 id="game-box-title">Đập bug giải khuây</h3>
        <button type="button" class="game-x" data-close title="Đóng (Esc)" aria-label="Đóng">×</button></div>
      <div class="game-box-body"></div>
      <div class="game-note" hidden></div>
    </section>`;
  win.addEventListener("click", event => { if (event.target.closest("[data-close]")) closeGame(); });
  document.body.appendChild(win);
  return win;
}

// The page under the window takes no clicks or focus; toasts and confetti stay on top.
function coverPage(on) {
  for (const el of document.body.children) if (el !== win && !el.matches("#toasts, #fx, script")) el.inert = on;
  document.documentElement.classList.toggle("game-open", on);
}

export function openGame(from) {
  const w = windowEl();
  if (!w.hidden) return;
  build();
  opener = from || null;
  const slot = root.parentElement && root.parentElement.id === "game-slot" ? root.parentElement : null;
  root.style.setProperty("--phase", phase());
  w.querySelector(".game-box-body").replaceChildren(root); // a round under way carries on in the window
  if (slot) slot.innerHTML = AWAY;
  w.hidden = false;
  coverPage(true);
  renderNote();
  (ui.screen.hidden ? w.querySelector(".game-x") : ui.screen.querySelector("button") || w.querySelector(".game-x")).focus({ preventScroll: true });
  kick();
}

export function closeGame() {
  if (!win || win.hidden) return;
  pause();
  win.hidden = true;
  coverPage(false);
  const slot = document.getElementById("game-slot");
  if (slot) {
    root.style.setProperty("--phase", phase());
    slot.replaceChildren(root);
  } else {
    root.remove();
  }
  if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

// The window's last line: what the runs are doing while the user plays ({ text, href, label }).
export function setGameNote(next) {
  note = next || {};
  renderNote();
}

function renderNote() {
  if (!win) return;
  const el = win.querySelector(".game-note");
  el.hidden = !note.text;
  el.innerHTML = note.text ? `${esc(note.text)}${note.href ? ` <a href="${esc(note.href)}" data-close>${esc(note.label || "Xem")}</a>` : ""}` : "";
}
