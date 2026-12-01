/* Редактор коллажных вырезок.

   Модель: у каждой фотографии свой стек слоёв на ПОЛНОМ холсте исходника
   (одинаковые координаты — части собираются обратно простым наложением).
   Выделение — отдельный альфа-холст того же размера: лассо и полигон
   заливают путь, Vision и палочка кладут маску, Shift/⌥ складывают и вычитают.
   «Вырезать в слой» переносит пиксели активного слоя под выделением в новый
   слой, в активном остаётся дыра — её потом закрашивают кистью «под слоем»
   (destination-over: краска ложится только туда, где слой прозрачен).

   Слои — ручная работа: каждое изменение уезжает на сервер PNG-ом
   (с задержкой), так что перезагрузка вкладки ничего не теряет. */
"use strict";

const $ = (id) => document.getElementById(id);
const TOKEN = new URLSearchParams(location.search).get("t") || "";
const MAX_UNDO = 14;

function api(path, opts = {}) {
  const headers = Object.assign({ "X-Review-Token": TOKEN }, opts.headers || {});
  return fetch(path, Object.assign({}, opts, { headers }));
}
function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
     stroke-linecap="round" stroke-linejoin="round">${(window.ICONS || {})[name] || ""}</svg>`;
}
function applyIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
}
function newCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}
function copyCanvas(src) {
  const c = newCanvas(src.width, src.height);
  c.getContext("2d").drawImage(src, 0, 0);
  return c;
}
function loadImg(url) {
  return new Promise((ok, bad) => {
    const im = new Image();
    im.onload = () => ok(im);
    im.onerror = () => bad(new Error("не загрузилась " + url));
    im.src = url;
  });
}
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}
function busy(on, msg) {
  $("busy").classList.toggle("hidden", !on);
  if (msg) $("busy-msg").textContent = msg;
}

// ------------------------------------------------------------------ состояние

const S = {
  cut: null,
  exportDir: "",
  images: [],          // см. loadImage
  cur: 0,
  tool: "poly",
  selMode: "new",
  brush: { size: 24, hard: 70, mode: "over" },
  eraser: { size: 30, hard: 60 },
  wand: { tol: 32, contig: true },
  smart: { mode: "foreground" },
  color: "#7a6a5a",
  view: { s: 1, ox: 0, oy: 0 },
  cursor: null,        // экранные координаты указателя над холстом
  space: false,
  drag: null,          // текущий жест
  poly: null,          // { pts, mode } — полигон в работе
  sent: false,
  ghostAll: (() => { try { return localStorage.getItem("cut.ghostAll") === "1"; } catch (e) { return false; } })(),
  saveTimer: 0,
  saving: Promise.resolve(),
  unsaved: false,
};
const I = () => S.images[S.cur];
const activeLayer = () => { const im = I(); return im.layers.find((L) => L.id === im.active) || im.layers[im.layers.length - 1]; };

// ------------------------------------------------------------------ загрузка

async function boot() {
  applyIcons();
  const r = await api("/api/state");
  if (!r.ok) { document.body.innerHTML = "<p style='padding:30px'>Нет доступа: нужна ссылка с токеном.</p>"; return; }
  const data = await r.json();
  S.cut = data.cut;
  S.exportDir = data.export;
  S.sent = S.cut.status === "submitted";
  $("ttl").textContent = S.cut.title;
  document.title = "Вырезки · " + S.cut.title;
  S.images = S.cut.images.map((m) => ({
    n: m.n, name: m.name, w: m.w, h: m.h, meta: m.layers, saved: new Set(m.saved || []),
    next_lid: m.next_lid || 1, layers: [], active: null, sel: null, selOn: false, ghost: null,
    overlay: null, undo: [], redo: [], loaded: false, view: null, metaDirty: false,
  }));
  renderImgTabs();
  renderSubmit();
  setTool("poly");
  // холст меряем по факту: колонка справа и шапка могут поменять размер
  new ResizeObserver(() => {
    resize();
    if (!S.userView && I() && I().loaded) fit();
  }).observe($("vp"));
  resize();
  await switchImage(0);
}

async function loadImage(im) {
  if (im.loaded) return;
  busy(true, "Загружаю " + im.name + "…");
  try {
    const src = await loadImg(`/img/${im.n}?t=${encodeURIComponent(TOKEN)}`);
    im.src = src;
    for (const m of im.meta) {
      const L = { id: m.id, name: m.name, visible: m.visible !== false, base: !!m.base,
                  cv: newCanvas(im.w, im.h), dirty: false };
      const g = L.cv.getContext("2d");
      if (im.saved.has(m.id)) {
        try {
          const px = await loadImg(`/api/layer/${im.n}/${m.id}.png?t=${encodeURIComponent(TOKEN)}&v=${Date.now()}`);
          g.drawImage(px, 0, 0);
        } catch (e) { if (L.base) g.drawImage(src, 0, 0); }
      } else if (L.base) {
        g.drawImage(src, 0, 0);
      }
      im.layers.push(L);
    }
    if (!im.layers.length) {
      const L = { id: "L0", name: "исходник", visible: true, base: true, cv: newCanvas(im.w, im.h), dirty: false };
      L.cv.getContext("2d").drawImage(src, 0, 0);
      im.layers.push(L);
    }
    im.active = (im.layers.find((L) => L.base) || im.layers[0]).id;
    // кисть по умолчанию — под размер картинки, а не фиксированные пиксели
    if (!S.brushTouched) {
      const k = Math.max(im.w, im.h);
      S.brush.size = Math.max(4, Math.round(k / 70));
      S.eraser.size = Math.max(6, Math.round(k / 50));
    }
    im.sel = newCanvas(im.w, im.h);
    im.overlay = newCanvas(im.w, im.h);
    im.loaded = true;
  } finally {
    busy(false);
  }
}

async function switchImage(n) {
  if (S.poly) S.poly = null;
  const prev = I();
  if (prev && prev.loaded) prev.view = Object.assign({}, S.view);
  S.cur = n;
  renderImgTabs();
  await loadImage(I());
  S.userView = !!I().view;
  if (I().view) S.view = Object.assign({}, I().view); else fit();
  updateOverlay();
  renderLayers();
  render();
}

function renderImgTabs() {
  const box = $("imgs");
  box.innerHTML = "";
  if (S.images.length < 2) return;
  S.images.forEach((im, i) => {
    const b = document.createElement("button");
    b.textContent = `${i + 1}. ${im.name}`;
    b.title = `${im.name} · ${im.w}×${im.h}`;
    b.className = i === S.cur ? "on" : "";
    b.onclick = () => switchImage(i);
    box.appendChild(b);
  });
}

// ------------------------------------------------------------------ вид

const cv = $("cv");
const ctx = cv.getContext("2d");
let dpr = window.devicePixelRatio || 1;
const checker = (() => {
  const c = newCanvas(16, 16), g = c.getContext("2d");
  g.fillStyle = "#2c2c31"; g.fillRect(0, 0, 16, 16);
  g.fillStyle = "#3a3a40"; g.fillRect(0, 0, 8, 8); g.fillRect(8, 8, 8, 8);
  return ctx.createPattern(c, "repeat");
})();

function vpSize() { const vp = $("vp"); return { W: vp.clientWidth, H: vp.clientHeight }; }

function resize() {
  dpr = window.devicePixelRatio || 1;
  const { W, H } = vpSize();
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  render();
}

function fit() {
  const im = I(); if (!im) return;
  const { W, H } = vpSize();
  const s = Math.min((W - 48) / im.w, (H - 48) / im.h);
  S.view = { s, ox: (W - im.w * s) / 2, oy: (H - im.h * s) / 2 };
  overlaySoon();
  render();
}

function zoomAt(factor, sx, sy) {
  S.userView = true;
  const v = S.view;
  const s = Math.max(0.02, Math.min(32, v.s * factor));
  const k = s / v.s;
  v.ox = sx - (sx - v.ox) * k;
  v.oy = sy - (sy - v.oy) * k;
  v.s = s;
  overlaySoon();
  render();
}

function toImg(e) {
  const r = cv.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  return { x: (sx - S.view.ox) / S.view.s, y: (sy - S.view.oy) / S.view.s, sx, sy };
}

let raf = 0;
function render() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; draw(); });
}

function draw() {
  const im = I();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const { W, H } = vpSize();
  ctx.clearRect(0, 0, W, H);
  if (!im || !im.loaded) return;
  const { s, ox, oy } = S.view;
  const dw = im.w * s, dh = im.h * s;

  ctx.fillStyle = checker;
  ctx.fillRect(ox, oy, dw, dh);
  ctx.imageSmoothingEnabled = s < 2;
  ctx.imageSmoothingQuality = "high";
  for (const L of im.layers) {
    if (!L.visible) continue;
    ctx.globalAlpha = isGhost(im, L) ? GHOST_ALPHA : 1;
    ctx.drawImage(L.cv, ox, oy, dw, dh);
  }
  ctx.globalAlpha = 1;
  if (im.selOn) ctx.drawImage(im.overlay, ox, oy, dw, dh);

  // жест в работе
  const d = S.drag;
  if (d && d.kind === "lasso") pathPreview(d.pts, false);
  if (S.poly) {
    const pts = S.poly.pts.slice();
    if (S.cursor) pts.push({ x: (S.cursor.sx - ox) / s, y: (S.cursor.sy - oy) / s });
    pathPreview(pts, false);
    // вершины и «магнит» первой точки
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    S.poly.pts.forEach((p, i) => {
      const x = ox + p.x * s, y = oy + p.y * s;
      ctx.beginPath();
      ctx.arc(x, y, i === 0 ? 5 : 3, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 && nearFirst() ? "#0a84ff" : "#fff";
      ctx.fill();
      ctx.lineWidth = 1.2; ctx.strokeStyle = "#000"; ctx.stroke();
    });
  }
  if (d && d.kind === "box") {
    const x0 = ox + Math.min(d.a.x, d.b.x) * s, y0 = oy + Math.min(d.a.y, d.b.y) * s;
    const x1 = ox + Math.max(d.a.x, d.b.x) * s, y1 = oy + Math.max(d.a.y, d.b.y) * s;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.5; ctx.strokeStyle = "#fff";
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.lineDashOffset = 5; ctx.strokeStyle = "#000";
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.setLineDash([]); ctx.lineDashOffset = 0;
  }
  // кружок кисти
  if (S.cursor && (S.tool === "brush" || S.tool === "eraser") && !S.space) {
    const size = S.tool === "brush" ? S.brush.size : S.eraser.size;
    const r = Math.max(1.5, size * s / 2);
    ctx.beginPath(); ctx.arc(S.cursor.sx, S.cursor.sy, r, 0, Math.PI * 2);
    ctx.lineWidth = 1; ctx.strokeStyle = "rgba(0,0,0,.8)"; ctx.stroke();
    ctx.beginPath(); ctx.arc(S.cursor.sx, S.cursor.sy, Math.max(0.5, r - 1), 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(255,255,255,.9)"; ctx.stroke();
    if (S.tool === "brush" && S.brush.mode === "under") {
      ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.font = "10px -apple-system";
      ctx.fillText("под", S.cursor.sx + r + 4, S.cursor.sy + 3);
    }
  }
}

function pathPreview(pts, closed) {
  if (pts.length < 2) return;
  const { s, ox, oy } = S.view;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, ox + p.x * s, oy + p.y * s));
  if (closed) ctx.closePath();
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = "#fff"; ctx.stroke();
  ctx.lineDashOffset = 5; ctx.strokeStyle = "#000"; ctx.stroke();
  ctx.setLineDash([]); ctx.lineDashOffset = 0;
}

// Полупрозрачность — только вид на экране, в PNG она не попадает.
// Последний вырезанный слой «призрачный» до следующего выреза: режешь по
// этапам и видишь, что уже унесено. Настройка ghostAll делает так со всеми
// вырезками сразу — чтобы работать с фоном под ними.
const GHOST_ALPHA = 0.4;
function isGhost(im, L) {
  if (L.base) return false;
  return L.id === im.ghost || S.ghostAll;
}

// Оверлей выделения: снаружи притемнено, внутри голубой отлив, по краю светлая
// кромка. Толщина кромки в пикселях исходника зависит от зума — пересчитываем.
let overlayTimer = 0;
function overlaySoon() { clearTimeout(overlayTimer); overlayTimer = setTimeout(() => { updateOverlay(); render(); }, 120); }

function updateOverlay() {
  const im = I(); if (!im || !im.loaded) return;
  const o = im.overlay, g = o.getContext("2d");
  g.globalCompositeOperation = "source-over";
  g.clearRect(0, 0, im.w, im.h);
  if (!im.selOn) return;
  g.fillStyle = "rgba(0,0,0,.5)";
  g.fillRect(0, 0, im.w, im.h);
  g.globalCompositeOperation = "destination-out";
  g.drawImage(im.sel, 0, 0);
  // голубой отлив внутри
  const tint = copyCanvas(im.sel), tg = tint.getContext("2d");
  tg.globalCompositeOperation = "source-in";
  tg.fillStyle = "rgba(10,132,255,.22)";
  tg.fillRect(0, 0, im.w, im.h);
  g.globalCompositeOperation = "source-over";
  g.drawImage(tint, 0, 0);
  // кромка: расширенное минус суженное
  const d = Math.max(1, Math.round(1.2 / S.view.s));
  const edge = morph(im.sel, d, true), eg = edge.getContext("2d");
  eg.globalCompositeOperation = "destination-out";
  eg.drawImage(morph(im.sel, d, false), 0, 0);
  eg.globalCompositeOperation = "source-in";
  eg.fillStyle = "rgba(255,255,255,.95)";
  eg.fillRect(0, 0, im.w, im.h);
  g.drawImage(edge, 0, 0);
}

// Расширить (grow=true) или сузить альфа-маску на d пикселей сдвигами.
function morph(src, d, grow) {
  const c = copyCanvas(src), g = c.getContext("2d");
  g.globalCompositeOperation = grow ? "source-over" : "destination-in";
  const steps = [];
  for (let a = 0; a < 8; a++) steps.push([Math.round(Math.cos(a * Math.PI / 4) * d), Math.round(Math.sin(a * Math.PI / 4) * d)]);
  for (const [dx, dy] of steps) g.drawImage(src, dx, dy);
  return c;
}

// ------------------------------------------------------------------ отмена

function snap(o) {
  const im = I();
  const st = { pixels: new Map(), layers: null, sel: null, active: im.active };
  for (const L of o.pixels || []) st.pixels.set(L, copyCanvas(L.cv));
  if (o.layers) st.layers = im.layers.map((L) => ({ L, name: L.name, visible: L.visible }));
  if (o.sel) st.sel = { cv: copyCanvas(im.sel), on: im.selOn };
  return st;
}

function restore(st) {
  const im = I();
  const inv = { pixels: new Map(), layers: null, sel: null, active: im.active };
  for (const [L, c] of st.pixels) { inv.pixels.set(L, L.cv); L.cv = c; L.dirty = true; }
  if (st.layers) {
    inv.layers = im.layers.map((L) => ({ L, name: L.name, visible: L.visible }));
    const had = new Set(im.layers);
    im.layers = st.layers.map((x) => { x.L.name = x.name; x.L.visible = x.visible; return x.L; });
    for (const L of im.layers) if (!had.has(L)) L.dirty = true;   // вернулся удалённый — залить заново
    im.metaDirty = true;
  }
  if (st.sel) { inv.sel = { cv: im.sel, on: im.selOn }; im.sel = st.sel.cv; im.selOn = st.sel.on; }
  im.active = im.layers.some((L) => L.id === st.active) ? st.active : im.layers[im.layers.length - 1].id;
  return inv;
}

function pushUndo(o) {
  const im = I();
  im.undo.push(snap(o));
  if (im.undo.length > MAX_UNDO) im.undo.shift();
  im.redo = [];
}

function undo(redo = false) {
  const im = I();
  const from = redo ? im.redo : im.undo, to = redo ? im.undo : im.redo;
  const st = from.pop();
  if (!st) return toast(redo ? "Вернуть нечего" : "Отменять нечего");
  to.push(restore(st));
  updateOverlay(); renderLayers(); render(); scheduleSave();
}

// ------------------------------------------------------------------ выделение

function modeOf(e) {
  if (e.altKey) return "sub";
  if (e.shiftKey) return "add";
  return S.selMode;
}

function applySel(drawFn, mode) {
  const im = I();
  pushUndo({ sel: true });
  const g = im.sel.getContext("2d");
  if (mode === "new") g.clearRect(0, 0, im.w, im.h);
  g.globalCompositeOperation = mode === "sub" ? "destination-out" : "source-over";
  g.fillStyle = "#fff";
  drawFn(g);
  g.globalCompositeOperation = "source-over";
  im.selOn = true;
  updateOverlay();
  render();
  renderSelInfo();
}

function selPath(pts, mode) {
  if (pts.length < 3) return;
  applySel((g) => {
    g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
    g.closePath();
    g.fill();
  }, mode);
}

function selectAll() { applySel((g) => g.fillRect(0, 0, I().w, I().h), "new"); }

function deselect() {
  const im = I();
  if (!im.selOn) return;
  pushUndo({ sel: true });
  im.sel.getContext("2d").clearRect(0, 0, im.w, im.h);
  im.selOn = false;
  updateOverlay(); render(); renderSelInfo();
}

function invertSel() {
  const im = I();
  pushUndo({ sel: true });
  const c = newCanvas(im.w, im.h), g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, im.w, im.h);
  g.globalCompositeOperation = "destination-out";
  if (im.selOn) g.drawImage(im.sel, 0, 0);
  im.sel = c; im.selOn = true;
  updateOverlay(); render(); renderSelInfo();
}

function growSel(d) {
  const im = I();
  if (!im.selOn) return toast("Сначала выдели");
  pushUndo({ sel: true });
  im.sel = morph(im.sel, Math.abs(d), d > 0);
  updateOverlay(); render();
}

// Есть ли в маске хоть что-то и где оно — честный проход по альфе.
function alphaBox(c) {
  const w = c.width, h = c.height;
  const a = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (a[row + x * 4 + 3] > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function renderSelInfo() {
  const im = I();
  $("selinfo").textContent = im && im.selOn ? "есть · Enter — в слой" : "";
}

// --- умное выделение: Apple Vision на сервере
async function smartSelect(rect, point, mode) {
  const im = I();
  busy(true, S.smart.mode === "person" ? "Vision ищет человека…" : "Vision ищет объект…");
  try {
    const r = await api("/api/smart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ n: im.n, mode: S.smart.mode, rect, point }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      if (j.empty) {
        toast(point && !rect ? "Под кликом Vision видит фон — обведи объект рамкой или возьми палочку (W)"
                             : "В рамке Vision объектов не нашёл — попробуй лассо или палочку", 4200);
      } else toast("Vision: " + (j.error || r.status), 5000);
      return;
    }
    const x = +r.headers.get("X-Mask-X") || 0, y = +r.headers.get("X-Mask-Y") || 0;
    const bmp = await createImageBitmap(await r.blob());
    // маска серая (L8) — переводим яркость в альфу
    const m = newCanvas(bmp.width, bmp.height), g = m.getContext("2d", { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    const id = g.getImageData(0, 0, m.width, m.height), p = id.data;
    for (let i = 0; i < p.length; i += 4) { p[i + 3] = p[i]; p[i] = p[i + 1] = p[i + 2] = 255; }
    g.putImageData(id, 0, 0);
    applySel((sg) => sg.drawImage(m, x, y), mode);
  } catch (e) {
    toast("Vision: " + e.message, 5000);
  } finally {
    busy(false);
  }
}

// --- волшебная палочка: по цвету активного слоя
function wandSelect(pt, mode) {
  const im = I(), L = activeLayer();
  const w = im.w, h = im.h;
  const x0 = Math.floor(pt.x), y0 = Math.floor(pt.y);
  if (x0 < 0 || y0 < 0 || x0 >= w || y0 >= h) return;
  const src = L.cv.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const tol = S.wand.tol;
  const i0 = (y0 * w + x0) * 4;
  const r0 = src[i0], g0 = src[i0 + 1], b0 = src[i0 + 2], a0 = src[i0 + 3];
  const ok = (i) => {
    const j = i * 4;
    if (a0 < 10) return src[j + 3] < 10 + tol;
    return Math.abs(src[j] - r0) <= tol && Math.abs(src[j + 1] - g0) <= tol &&
           Math.abs(src[j + 2] - b0) <= tol && Math.abs(src[j + 3] - a0) <= tol + 10;
  };
  const out = new ImageData(w, h), o = out.data;
  const mark = (i) => { const j = i * 4; o[j] = o[j + 1] = o[j + 2] = 255; o[j + 3] = 255; };
  if (S.wand.contig) {
    const seen = new Uint8Array(w * h);
    const q = new Int32Array(w * h);
    let head = 0, tail = 0;
    q[tail++] = y0 * w + x0; seen[y0 * w + x0] = 1;
    while (head < tail) {
      const i = q[head++];
      mark(i);
      const x = i % w, y = (i - x) / w;
      if (x > 0 && !seen[i - 1]) { seen[i - 1] = 1; if (ok(i - 1)) q[tail++] = i - 1; }
      if (x < w - 1 && !seen[i + 1]) { seen[i + 1] = 1; if (ok(i + 1)) q[tail++] = i + 1; }
      if (y > 0 && !seen[i - w]) { seen[i - w] = 1; if (ok(i - w)) q[tail++] = i - w; }
      if (y < h - 1 && !seen[i + w]) { seen[i + w] = 1; if (ok(i + w)) q[tail++] = i + w; }
    }
  } else {
    for (let i = 0; i < w * h; i++) if (ok(i)) mark(i);
  }
  const m = newCanvas(w, h);
  m.getContext("2d").putImageData(out, 0, 0);
  applySel((g) => g.drawImage(m, 0, 0), mode);
}

// ------------------------------------------------------------------ слои

function newLayer(name) {
  const im = I();
  const L = { id: "L" + im.next_lid++, name, visible: true, base: false,
              cv: newCanvas(im.w, im.h), dirty: true };
  return L;
}

function cutToLayer(copyOnly) {
  const im = I();
  if (!im.selOn) return toast("Сначала выдели фрагмент: лассо, полигон (P) или умное (S)");
  const src = activeLayer();
  const L = newLayer("часть " + (im.layers.filter((x) => !x.base).length + 1));
  const g = L.cv.getContext("2d");
  g.drawImage(src.cv, 0, 0);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(im.sel, 0, 0);
  g.globalCompositeOperation = "source-over";
  if (!alphaBox(L.cv)) { im.next_lid--; return toast(`В «${src.name}» под выделением пусто`); }

  pushUndo({ pixels: copyOnly ? [] : [src], layers: true, sel: true });
  if (!copyOnly) {
    const sg = src.cv.getContext("2d");
    sg.globalCompositeOperation = "destination-out";
    sg.drawImage(im.sel, 0, 0);
    sg.globalCompositeOperation = "source-over";
    src.dirty = true;
  }
  im.layers.splice(im.layers.indexOf(src) + 1, 0, L);
  im.sel.getContext("2d").clearRect(0, 0, im.w, im.h);
  im.selOn = false;
  im.metaDirty = true;
  updateOverlay(); render(); renderSelInfo();
  renderLayers(L.id);
  scheduleSave();
  // активным остаётся исходный слой — следующую часть режем из него же.
  // Имя не спрашиваем: резать дальше можно сразу, переименовать — двойным
  // кликом когда угодно. Новый слой полупрозрачный до следующего выреза.
  im.ghost = L.id;
  renderLayers(L.id);
  toast(`«${L.name}» вырезан · полупрозрачный до следующего выреза · двойной клик — имя`);
}

function clearSelPixels() {
  const im = I();
  if (!im.selOn) return;
  const L = activeLayer();
  pushUndo({ pixels: [L] });
  const g = L.cv.getContext("2d");
  g.globalCompositeOperation = "destination-out";
  g.drawImage(im.sel, 0, 0);
  g.globalCompositeOperation = "source-over";
  L.dirty = true;
  render(); renderLayers(); scheduleSave();
  toast(`Стёрто под выделением в «${L.name}»`);
}

function addEmptyLayer() {
  const im = I();
  pushUndo({ layers: true });
  const L = newLayer("слой " + im.next_lid);
  const a = activeLayer();
  im.layers.splice(im.layers.indexOf(a) + 1, 0, L);
  im.active = L.id;
  im.metaDirty = true;
  renderLayers(); scheduleSave();
}

function moveLayer(L, dir) {
  const im = I();
  const i = im.layers.indexOf(L), j = i + dir;
  if (j < 0 || j >= im.layers.length) return;
  pushUndo({ layers: true });
  im.layers.splice(i, 1);
  im.layers.splice(j, 0, L);
  im.metaDirty = true;
  renderLayers(); render(); scheduleSave();
}

function deleteLayer(L) {
  const im = I();
  if (im.layers.length === 1) return toast("Последний слой не удалить");
  pushUndo({ layers: true });
  im.layers.splice(im.layers.indexOf(L), 1);
  if (im.active === L.id) im.active = im.layers[Math.max(0, im.layers.length - 1)].id;
  im.metaDirty = true;
  renderLayers(); render(); scheduleSave();
  toast(`Слой «${L.name}» удалён · ⌘Z вернёт`);
}

function toggleLayer(L) {
  pushUndo({ layers: true });
  L.visible = !L.visible;
  I().metaDirty = true;
  renderLayers(); render(); scheduleSave();
}

let renamingId = null;
function renderLayers(flashId) {
  const im = I(), box = $("layers");
  if (!im || !im.loaded) return;
  box.innerHTML = "";
  for (const L of im.layers.slice().reverse()) {
    const row = document.createElement("div");
    row.className = "layer" + (L.id === im.active ? " on" : "") + (L.visible ? "" : " off") +
                    (isGhost(im, L) && L.visible ? " ghost" : "") +
                    (L.id === flashId ? " flash" : "");
    row.dataset.id = L.id;

    const eye = document.createElement("button");
    eye.className = "eye"; eye.title = L.visible ? "Скрыть" : "Показать";
    eye.innerHTML = icon(L.visible ? "eye" : "eye-off");
    eye.onclick = (e) => { e.stopPropagation(); toggleLayer(L); };

    const th = newCanvas(80, 80);
    const k = Math.min(80 / im.w, 80 / im.h);
    th.getContext("2d").drawImage(L.cv, (80 - im.w * k) / 2, (80 - im.h * k) / 2, im.w * k, im.h * k);

    const name = document.createElement("div");
    name.className = "lname";
    name.textContent = L.name;
    name.title = L.name + (L.base ? " — исходная фотография" : "") + " · двойной клик — переименовать";
    name.ondblclick = (e) => { e.stopPropagation(); startRename(L); };

    const acts = document.createElement("div");
    acts.className = "lacts";
    const mk = (ic, title, fn) => {
      const b = document.createElement("button");
      b.innerHTML = icon(ic); b.title = title;
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      acts.appendChild(b);
    };
    mk("chevron-up", "Выше · ⌘]", () => moveLayer(L, +1));
    mk("chevron-down", "Ниже · ⌘[", () => moveLayer(L, -1));
    mk("trash-2", "Удалить слой", () => deleteLayer(L));

    row.append(eye, th, name, acts);
    row.onclick = () => { im.active = L.id; renderLayers(); updateHint(); };
    box.appendChild(row);
  }
  updateHint();
}

function startRename(L) {
  renamingId = L.id;
  const row = document.querySelector(`.layer[data-id="${L.id}"] .lname`);
  if (!row) return;
  const inp = document.createElement("input");
  inp.value = L.name;
  row.textContent = "";
  row.appendChild(inp);
  inp.focus(); inp.select();
  let done = false;
  const commit = (keep) => {
    if (done) return; done = true;
    renamingId = null;
    const v = inp.value.trim();
    if (keep && v && v !== L.name) {
      pushUndo({ layers: true });
      L.name = v.slice(0, 80);
      I().metaDirty = true;
      scheduleSave();
    }
    renderLayers();
  };
  inp.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") commit(true);
    if (e.key === "Escape") commit(false);
  };
  inp.onblur = () => commit(true);
}

// ------------------------------------------------------------------ кисть

let stampCache = { key: "", c: null };
function stamp(size, hard, color) {
  const key = `${size}|${hard}|${color}`;
  if (stampCache.key === key) return stampCache.c;
  const R = Math.max(0.5, size / 2);
  const n = Math.ceil(R * 2) + 2;
  const c = newCanvas(n, n), g = c.getContext("2d");
  const cx = n / 2;
  if (hard >= 99) {
    g.fillStyle = color;
    g.beginPath(); g.arc(cx, cx, R, 0, Math.PI * 2); g.fill();
  } else {
    const gr = g.createRadialGradient(cx, cx, R * hard / 100, cx, cx, R);
    gr.addColorStop(0, color);
    gr.addColorStop(1, color + "00");
    g.fillStyle = gr;
    g.fillRect(0, 0, n, n);
  }
  stampCache = { key, c };
  return c;
}

function brushParams() {
  if (S.tool === "eraser") return { size: S.eraser.size, hard: S.eraser.hard, op: "destination-out" };
  return { size: S.brush.size, hard: S.brush.hard,
           op: S.brush.mode === "under" ? "destination-over" : "source-over" };
}

function dab(L, a, b) {
  const p = brushParams();
  const st = stamp(p.size, p.hard, S.color);
  const g = L.cv.getContext("2d");
  g.globalCompositeOperation = p.op;
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const step = Math.max(0.6, p.size * 0.1);
  const n = Math.max(1, Math.ceil(dist / step));
  const off = st.width / 2;
  for (let i = a === b ? 0 : 1; i <= n; i++) {
    const t = i / n;
    g.drawImage(st, a.x + (b.x - a.x) * t - off, a.y + (b.y - a.y) * t - off);
  }
  g.globalCompositeOperation = "source-over";
}

function pickColor(pt) {
  const im = I();
  const x = Math.floor(pt.x), y = Math.floor(pt.y);
  if (x < 0 || y < 0 || x >= im.w || y >= im.h) return;
  const c = newCanvas(1, 1), g = c.getContext("2d", { willReadFrequently: true });
  for (const L of im.layers) if (L.visible) g.drawImage(L.cv, x, y, 1, 1, 0, 0, 1, 1);
  const [r, gg, b, a] = g.getImageData(0, 0, 1, 1).data;
  if (a < 5) return toast("Здесь прозрачно — цвет не взят");
  S.color = "#" + [r, gg, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  $("color").value = S.color;
  stampCache.key = "";
  toast("Цвет " + S.color);
}

// ------------------------------------------------------------------ указатель

function nearFirst() {
  if (!S.poly || S.poly.pts.length < 3 || !S.cursor) return false;
  const p = S.poly.pts[0], { s, ox, oy } = S.view;
  return Math.hypot(ox + p.x * s - S.cursor.sx, oy + p.y * s - S.cursor.sy) < 9;
}

function closePoly() {
  if (!S.poly) return;
  const { pts, mode } = S.poly;
  S.poly = null;
  if (pts.length >= 3) selPath(pts, mode);
  updateHint(); render();
}

let lastClick = { t: 0, x: 0, y: 0 };

cv.addEventListener("pointerdown", (e) => {
  if (!I() || !I().loaded) return;
  cv.setPointerCapture(e.pointerId);
  const p = toImg(e);
  S.cursor = { sx: p.sx, sy: p.sy };   // «магнит» первой точки меряем от места клика
  if (e.button === 1 || S.space || S.tool === "hand") {
    S.drag = { kind: "pan", sx: p.sx, sy: p.sy, ox: S.view.ox, oy: S.view.oy };
    cv.classList.add("grabbing");
    return;
  }
  if (e.button !== 0) return;
  const t = S.tool;
  if (t === "lasso") {
    S.drag = { kind: "lasso", pts: [p], mode: modeOf(e) };
  } else if (t === "poly") {
    const dbl = performance.now() - lastClick.t < 320 && Math.hypot(p.sx - lastClick.x, p.sy - lastClick.y) < 6;
    lastClick = { t: performance.now(), x: p.sx, y: p.sy };
    if (!S.poly) { S.poly = { pts: [{ x: p.x, y: p.y }], mode: modeOf(e) }; }
    else if (nearFirst() || dbl) { closePoly(); }
    else S.poly.pts.push({ x: p.x, y: p.y });
    updateHint();
  } else if (t === "smart") {
    S.drag = { kind: "box", a: p, b: p, mode: modeOf(e) };
  } else if (t === "wand") {
    wandSelect(p, modeOf(e));
  } else if (t === "brush" || t === "eraser") {
    if (t === "brush" && e.altKey) return pickColor(p);
    const L = activeLayer();
    if (!L.visible) toast(`Слой «${L.name}» скрыт — рисуешь вслепую`);
    pushUndo({ pixels: [L] });
    if (I().ghost === L.id) I().ghost = null;
    S.drag = { kind: "paint", L, last: p };
    dab(L, p, p);
  } else if (t === "picker") {
    pickColor(p);
  }
  render();
});

cv.addEventListener("pointermove", (e) => {
  const p = toImg(e);
  S.cursor = { sx: p.sx, sy: p.sy };
  const d = S.drag;
  if (d) {
    if (d.kind === "pan") {
      S.userView = true;
      S.view.ox = d.ox + (p.sx - d.sx);
      S.view.oy = d.oy + (p.sy - d.sy);
    } else if (d.kind === "lasso") {
      const q = d.pts[d.pts.length - 1];
      if (Math.hypot((p.x - q.x) * S.view.s, (p.y - q.y) * S.view.s) > 1.5) d.pts.push(p);
    } else if (d.kind === "box") {
      d.b = p;
    } else if (d.kind === "paint") {
      for (const ev of (e.getCoalescedEvents ? e.getCoalescedEvents() : [e])) {
        const q = toImg(ev);
        dab(d.L, d.last, q);
        d.last = q;
      }
    }
  }
  render();
});

cv.addEventListener("pointerup", (e) => {
  const d = S.drag;
  S.drag = null;
  cv.classList.remove("grabbing");
  if (!d) return;
  if (d.kind === "pan") { overlaySoon(); return; }
  const up = toImg(e);
  if (d.kind === "lasso") {
    d.pts.push(up);
    if (d.pts.length >= 3) selPath(d.pts, d.mode);
  } else if (d.kind === "box") {
    d.b = up;                          // конец рамки — по отпусканию, не по последнему move
    const im = I();
    const wpx = Math.abs(d.b.sx - d.a.sx), hpx = Math.abs(d.b.sy - d.a.sy);
    const clamp = (v, m) => Math.max(0, Math.min(m, v));
    if (wpx < 5 && hpx < 5) {
      if (d.a.x < 0 || d.a.y < 0 || d.a.x >= im.w || d.a.y >= im.h) return;
      smartSelect(null, [d.a.x, d.a.y], d.mode);
    } else {
      const x0 = clamp(Math.min(d.a.x, d.b.x), im.w), y0 = clamp(Math.min(d.a.y, d.b.y), im.h);
      const x1 = clamp(Math.max(d.a.x, d.b.x), im.w), y1 = clamp(Math.max(d.a.y, d.b.y), im.h);
      if (x1 - x0 < 4 || y1 - y0 < 4) return;
      smartSelect([x0, y0, x1 - x0, y1 - y0], null, d.mode);
    }
  } else if (d.kind === "paint") {
    d.L.dirty = true;
    renderLayers();
    scheduleSave();
  }
  render();
});

cv.addEventListener("pointerleave", () => { if (!S.drag) { S.cursor = null; render(); } });

$("vp").addEventListener("wheel", (e) => {
  e.preventDefault();
  const r = cv.getBoundingClientRect();
  if (e.ctrlKey || e.metaKey || e.altKey) {
    zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.003)), e.clientX - r.left, e.clientY - r.top);
  } else {
    S.userView = true;
    S.view.ox -= e.deltaX;
    S.view.oy -= e.deltaY;
    render();
  }
}, { passive: false });

// ------------------------------------------------------------------ инструменты

const HINTS = {
  lasso: "Обведи от руки · Shift — добавить · ⌥ — вычесть",
  poly: "Клик — вершина · клик в первую точку, двойной клик или Enter — замкнуть · ⌫ — убрать вершину · Esc — сброс",
  smart: "Клик — объект под курсором · рамка — всё, что в ней · Shift добавить, ⌥ вычесть",
  wand: "Клик — область похожего цвета в активном слое",
  brush: "Рисует по активному слою · «Под слоем» — только в прозрачном (закрыть дыру) · ⌥ — пипетка · [ ] размер",
  eraser: "Стирает активный слой · [ ] размер",
  picker: "Клик — взять цвет с видимой картинки",
  hand: "Тяни, чтобы двигать · колесо с ⌘ или щипок — зум · ⌘0 — вписать",
};

function updateHint() {
  const im = I();
  let h = HINTS[S.tool] || "";
  if (S.tool === "poly" && S.poly) h = `Вершин: ${S.poly.pts.length} · ` + HINTS.poly;
  if (im && im.loaded && ["lasso", "poly", "smart", "wand", "brush", "eraser"].includes(S.tool)) {
    const L = activeLayer();
    h = `слой «${L.name}» · ` + h;
  }
  $("hint").textContent = h;
}

function setTool(t) {
  if (S.poly && t !== "poly") S.poly = null;
  S.tool = t;
  document.querySelectorAll("#tools [data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === t));
  cv.className = t === "hand" ? "grab" : (t === "brush" || t === "eraser") ? "nocursor" : "";
  renderOpts();
  updateHint();
  render();
}

function slider(label, min, max, val, on, suffix = "") {
  const l = document.createElement("label");
  l.textContent = label;
  const inp = document.createElement("input");
  inp.type = "range"; inp.min = min; inp.max = max; inp.value = val;
  const v = document.createElement("span");
  v.className = "val"; v.textContent = val + suffix;
  inp.oninput = () => { v.textContent = inp.value + suffix; on(+inp.value); S.brushTouched = true; render(); };
  l.append(inp, v);
  return l;
}
function seg(options, cur, on) {
  const s = document.createElement("div");
  s.className = "seg";
  for (const [val, text] of options) {
    const b = document.createElement("button");
    b.textContent = text;
    b.className = val === cur ? "on" : "";
    b.onclick = () => { on(val); renderOpts(); render(); };
    s.appendChild(b);
  }
  return s;
}

function renderOpts() {
  const box = $("opts");
  box.innerHTML = "";
  const t = S.tool;
  if (t === "brush") {
    box.append(
      seg([["over", "Поверх"], ["under", "Под слоем"]], S.brush.mode, (v) => { S.brush.mode = v; }),
      slider("Размер", 1, 400, S.brush.size, (v) => { S.brush.size = v; }, " px"),
      slider("Жёсткость", 0, 100, S.brush.hard, (v) => { S.brush.hard = v; }, "%"),
    );
  } else if (t === "eraser") {
    box.append(
      slider("Размер", 1, 400, S.eraser.size, (v) => { S.eraser.size = v; }, " px"),
      slider("Жёсткость", 0, 100, S.eraser.hard, (v) => { S.eraser.hard = v; }, "%"),
    );
  } else if (t === "wand") {
    const c = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = S.wand.contig;
    cb.onchange = () => { S.wand.contig = cb.checked; };
    c.append(cb, document.createTextNode("Смежные"));
    box.append(slider("Допуск", 0, 128, S.wand.tol, (v) => { S.wand.tol = v; }), c);
  } else if (t === "smart") {
    box.append(seg([["foreground", "Предметы"], ["person", "Люди"]], S.smart.mode, (v) => { S.smart.mode = v; }));
  }
}

document.querySelectorAll("#tools [data-tool]").forEach((b) => { b.onclick = () => setTool(b.dataset.tool); });
document.querySelectorAll("#selmode [data-mode]").forEach((b) => {
  b.onclick = () => { S.selMode = b.dataset.mode; syncSelMode(); };
});
function syncSelMode() {
  document.querySelectorAll("#selmode [data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === S.selMode));
}
syncSelMode();

$("color").oninput = (e) => { S.color = e.target.value; stampCache.key = ""; };
$("btn-cut").onclick = () => cutToLayer(false);
$("btn-copy").onclick = () => cutToLayer(true);
$("btn-invert").onclick = invertSel;
$("btn-deselect").onclick = deselect;
$("btn-grow").onclick = () => growSel(2);
$("btn-shrink").onclick = () => growSel(-2);
$("btn-newlayer").onclick = addEmptyLayer;
function setGhostAll(on) {
  S.ghostAll = on;
  try { localStorage.setItem("cut.ghostAll", on ? "1" : "0"); } catch (e) { /* вкладка без хранилища */ }
  $("ghost-all").checked = on;
  renderLayers(); render();
}
$("ghost-all").checked = S.ghostAll;
$("ghost-all").onchange = (e) => setGhostAll(e.target.checked);
$("btn-undo").onclick = () => undo(false);
$("btn-redo").onclick = () => undo(true);

// ------------------------------------------------------------------ клавиатура

const KEYS = { l: "lasso", p: "poly", s: "smart", w: "wand", b: "brush", e: "eraser", i: "picker", h: "hand" };
const CODES = { KeyL: "l", KeyP: "p", KeyS: "s", KeyW: "w", KeyB: "b", KeyE: "e", KeyI: "i", KeyH: "h",
                KeyZ: "z", KeyD: "d", KeyJ: "j", KeyA: "a", KeyU: "u", BracketLeft: "[", BracketRight: "]",
                Digit0: "0", Digit1: "1", Equal: "=", Minus: "-" };

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" && e.target.type !== "range" && e.target.type !== "checkbox") return;
  const im = I(); if (!im || !im.loaded) return;
  const k = CODES[e.code] || e.key.toLowerCase();   // по коду: работает и в русской раскладке
  const mod = e.metaKey || e.ctrlKey;

  if (e.code === "Space") { if (!S.space) { S.space = true; cv.classList.add("grab"); } e.preventDefault(); return; }
  if (mod && k === "z") { e.preventDefault(); return undo(e.shiftKey); }
  if (mod && k === "d") { e.preventDefault(); return deselect(); }
  if (mod && k === "i" && e.shiftKey) { e.preventDefault(); return invertSel(); }
  if (mod && k === "a") { e.preventDefault(); return selectAll(); }
  if (mod && k === "j") { e.preventDefault(); return cutToLayer(!e.shiftKey); }
  if (mod && k === "0") { e.preventDefault(); return fit(); }
  if (mod && k === "1") { e.preventDefault(); const { W, H } = vpSize(); return zoomAt(1 / S.view.s, W / 2, H / 2); }
  if (mod && (k === "=" || k === "+")) { e.preventDefault(); const { W, H } = vpSize(); return zoomAt(1.4, W / 2, H / 2); }
  if (mod && k === "-") { e.preventDefault(); const { W, H } = vpSize(); return zoomAt(1 / 1.4, W / 2, H / 2); }
  if (mod && (k === "]" || k === "[")) { e.preventDefault(); return moveLayer(activeLayer(), k === "]" ? 1 : -1); }
  if (mod) return;

  if (e.key === "Enter") {
    e.preventDefault();
    if (S.poly) return closePoly();
    return cutToLayer(false);
  }
  if (e.key === "Escape") {
    if (S.poly) { S.poly = null; updateHint(); return render(); }
    if (S.drag && S.drag.kind === "lasso") { S.drag = null; return render(); }
    return deselect();
  }
  if (e.key === "Backspace" || e.key === "Delete") {
    e.preventDefault();
    if (S.poly) {
      S.poly.pts.pop();
      if (!S.poly.pts.length) S.poly = null;
      updateHint(); return render();
    }
    return clearSelPixels();
  }
  if (k === "[" || k === "]") {
    const o = S.tool === "eraser" ? S.eraser : S.brush;
    if (e.shiftKey) o.hard = Math.max(0, Math.min(100, o.hard + (k === "]" ? 10 : -10)));
    else o.size = Math.max(1, Math.min(400, Math.round(o.size * (k === "]" ? 1.2 : 1 / 1.2))));
    renderOpts(); return render();
  }
  if (e.code === "KeyG" && e.shiftKey) { setGhostAll(!S.ghostAll); toast(S.ghostAll ? "Вырезки полупрозрачные" : "Вырезки непрозрачные"); return; }
  if (k === "u") { S.brush.mode = S.brush.mode === "under" ? "over" : "under"; renderOpts(); toast(S.brush.mode === "under" ? "Кисть: под слоем" : "Кисть: поверх"); return render(); }
  if (KEYS[k]) setTool(KEYS[k]);
});
document.addEventListener("keyup", (e) => {
  if (e.code === "Space") { S.space = false; cv.classList.remove("grab"); if (S.tool === "hand") cv.classList.add("grab"); render(); }
});

// ------------------------------------------------------------------ сохранение

function setStatus(t, cls = "") { const s = $("status"); s.textContent = t; s.className = "status " + cls; }

function scheduleSave() {
  S.unsaved = true;
  if (!S.sent) setStatus("не сохранено");
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(() => flush(), 1200);
}

function toBlob(c) { return new Promise((ok) => c.toBlob(ok, "image/png")); }

function flush() {
  clearTimeout(S.saveTimer);
  S.saving = S.saving.then(doFlush).catch((e) => { setStatus("не сохранилось: " + e.message, ""); });
  return S.saving;
}

async function doFlush() {
  let any = false;
  for (const im of S.images) {
    if (!im.loaded) continue;
    let touched = im.metaDirty;
    for (const L of im.layers) {
      if (!L.dirty) continue;
      L.dirty = false;
      touched = true;
      if (!S.sent) setStatus("сохраняю…");
      const blob = await toBlob(L.cv);
      const r = await api(`/api/layer/${im.n}/${L.id}`, { method: "PUT", body: blob,
                                                           headers: { "Content-Type": "image/png" } });
      if (!r.ok) { L.dirty = true; throw new Error((await r.json().catch(() => ({}))).error || r.status); }
      im.saved.add(L.id);
    }
    if (touched) {
      im.metaDirty = false;
      const r = await api("/api/meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n: im.n, next_lid: im.next_lid,
          layers: im.layers.map((L) => ({ id: L.id, name: L.name, visible: L.visible, base: L.base })) }),
      });
      if (!r.ok) { im.metaDirty = true; throw new Error("meta " + r.status); }
      any = true;
    }
  }
  S.unsaved = S.images.some((im) => im.loaded && (im.metaDirty || im.layers.some((L) => L.dirty)));
  if (!S.sent) setStatus(S.unsaved ? "не сохранено" : any ? "сохранено" : $("status").textContent);
}

window.addEventListener("beforeunload", (e) => {
  if (S.unsaved) { flush(); e.preventDefault(); e.returnValue = ""; }
});

// ------------------------------------------------------------------ отправка

function renderSubmit() {
  const b = $("btn-submit");
  b.textContent = S.sent ? "Вернуться к правке" : "Отправить агенту";
  b.className = S.sent ? "send ghost-send" : "send";
  if (S.sent) setStatus("отправлено ✓", "sent");
}

$("btn-submit").onclick = async () => {
  if (S.sent) {
    await api("/api/reopen", { method: "POST" });
    S.sent = false; renderSubmit(); setStatus("правится");
    return;
  }
  const cuts = S.images.reduce((n, im) => n + (im.loaded ? im.layers.filter((L) => !L.base).length : im.meta.filter((L) => !L.base).length), 0);
  if (!cuts && !confirm("Ни одного вырезанного слоя. Всё равно отправить?")) return;
  const b = $("btn-submit");
  b.disabled = true;
  setStatus("сохраняю и собираю PNG…");
  try {
    await flush();
    if (S.unsaved) throw new Error("не всё сохранилось");
    const r = await api("/api/submit", { method: "POST" });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
    S.sent = true;
    renderSubmit();
    toast("Отправлено агенту · " + j.export, 5000);
  } catch (e) {
    setStatus("не отправилось: " + e.message);
  } finally {
    b.disabled = false;
  }
};

boot().catch((e) => { console.error(e); toast("Ошибка: " + e.message, 8000); });
