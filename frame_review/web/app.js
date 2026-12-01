"use strict";
/* Клиент ревью. Канвас нужен только чтобы собирать жесты: он отдаёт
   вектор в нормализованных координатах, а картинки рисует Pillow на сервере
   по оригиналу в полном разрешении. Геометрия здесь и в render.py совпадает:
   x по ширине, y по высоте, толщина и кегль — по высоте; у картинки x,y — центр,
   w,h — доли кадра, rot — градусы по часовой. */

const TOKEN = new URLSearchParams(location.search).get("t") || "";
const $ = (id) => document.getElementById(id);

const vid = $("vid"), cv = $("cv"), ctx = cv.getContext("2d");
const stage = $("stage"), track = $("track"), list = $("list");
const txt = $("comp-text"), textinput = $("textinput");

const COLORS = ["#ff453a", "#ffd60a", "#32d74b", "#0a84ff", "#ffffff"];

let S = { review: null, playback: null, fps: 25, dur: 0, w: 16, h: 9 };
let draft = newDraft();   // всегда существует; pinned=false — следует за плейхедом
let sel = null;           // id просматриваемого комментария
let selAt = 0;            // когда его выбрали — перемотке нужна фора
let selOp = null;         // индекс выделенной картинки в draft.ops
let tool = "select", color = COLORS[0], swRel = 0.005;
let stroke = null;        // текущий штрих
let drag = null;          // перетаскивание картинки
let revRAF = null, revRate = 0;
let rangeIn = null, rangeOut = null;
let lastSig = "";

function newDraft() {
  return { cid: null, t: 0, frame: null, t_out: null, ops: [], pinned: false };
}

/* ------------------------------------------------------------------ иконки */

const icon = (name) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
     stroke-linecap="round" stroke-linejoin="round">${(window.ICONS || {})[name] || ""}</svg>`;

function paintIcons(root) {
  for (const el of (root || document).querySelectorAll("[data-icon]")) {
    el.innerHTML = icon(el.dataset.icon);
  }
}

/* ------------------------------------------------------------------ сеть */

function api(path, opt = {}) {
  const sep = path.includes("?") ? "&" : "?";
  // для Blob тип проставит сам браузер, навязывать json нельзя
  const headers = opt.body instanceof Blob
    ? (opt.headers || {})
    : { "Content-Type": "application/json", ...(opt.headers || {}) };
  return fetch(path + sep + "t=" + encodeURIComponent(TOKEN), { ...opt, headers });
}

async function load() {
  const r = await api("/api/state");
  if (!r.ok) { $("gate-msg").textContent = "Сервер ревью не отвечает"; return; }
  const s = await r.json();
  S.review = s.review;
  S.playback = s.playback;
  const src = s.review.source || {};
  S.fps = +src.fps || 25;
  S.dur = +src.duration || 0;
  S.w = +src.width || 16;
  S.h = +src.height || 9;
  paint();
}

/* ------------------------------------------------------------------ кадры */

const frameOf = (t) => Math.max(0, Math.floor(t * S.fps + 1e-6));
const timeOf = (f) => (Math.max(0, f) + 0.5) / S.fps;   // середина кадра
const snap = (t) => timeOf(frameOf(t));
const nomFps = () => Math.max(1, Math.round(S.fps));
const startFrame = () => +((S.review && S.review.source) || {}).start_frame || 0;

function fmtTc(f) {
  const n = nomFps(), x = Math.max(0, f + startFrame());
  const p = (v) => String(v).padStart(2, "0");
  return `${p(Math.floor(x / (n * 3600)))}:${p(Math.floor(x / (n * 60)) % 60)}:` +
         `${p(Math.floor(x / n) % 60)}:${p(x % n)}`;
}

function seekFrame(f) {
  stopReverse();
  vid.pause();
  vid.currentTime = Math.min(Math.max(0, timeOf(f)), Math.max(0, S.dur - 1 / S.fps));
}
const stepFrame = (d) => seekFrame(frameOf(vid.currentTime) + d);

function plural(n, one, few, many) {
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 10 || h >= 20)) return few;
  return many;
}

const fmtDur = (s) => {
  s = Math.max(0, Math.round(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + ":" + String(s % 60).padStart(2, "0");
};

/* ------------------------------------------------------------------ канвас */

/* Сцена должна быть ровно того же отношения сторон, что и кадр: канвас
   накрывает её целиком, и любое несовпадение смещает пометки относительно
   картинки. CSS это надёжно не выражает, поэтому считаем сами. */
function layoutStage() {
  const wrap = stage.parentElement;
  const aw = wrap.clientWidth, ah = wrap.clientHeight;
  if (!aw || !ah) return;
  const ar = (S.w || 16) / (S.h || 9);
  let w = aw, h = aw / ar;
  if (h > ah) { h = ah; w = ah * ar; }
  stage.style.width = Math.floor(w) + "px";
  stage.style.height = Math.floor(h) + "px";
}

let lastFit = "";
function fitCanvas() {
  layoutStage();
  const r = cv.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const key = `${Math.round(r.width)}x${Math.round(r.height)}@${dpr}`;
  if (key === lastFit) return;        // смена размера стирает канвас — зря не трогаем
  lastFit = key;
  cv.width = Math.max(1, Math.round(r.width * dpr));
  cv.height = Math.max(1, Math.round(r.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redraw();
}

const cssSize = () => { const r = cv.getBoundingClientRect(); return [r.width, r.height]; };

function pxPt(e) {
  const r = cv.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function normPt(e) {
  const r = cv.getBoundingClientRect();
  return [
    Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
  ];
}

const selComment = () =>
  ((S.review && S.review.comments) || []).find((c) => c.id === sel) || null;

/* Сколько пометка держится на экране после своего кадра и сколько гаснет.
   Без этого на проигрывании её не поймать: один кадр глазом не выхватишь.
   Но и держать долго нельзя — за пару секунд в монтаже меняется всё,
   и пометка висит уже над чужой картинкой. */
const HOLD = 1.0, FADE = 0.4;

function liveList(t) {
  const out = [];
  const eps = 0.5 / (S.fps || 25);
  for (const c of ((S.review || {}).comments || [])) {
    if (!(c.ops || []).length) continue;
    const until = (c.t_out != null ? c.t_out : c.t) + HOLD;
    if (t < c.t - eps || t > until) continue;
    const left = until - t;
    out.push([c, left < FADE ? Math.max(0, left / FADE) : 1]);
  }
  return out;
}

/* картинки ассетов держим в памяти, иначе на каждый redraw будет мигание */
const imgCache = new Map();
function assetImg(name) {
  if (imgCache.has(name)) return imgCache.get(name);
  const im = new Image();
  im.onload = () => redraw();
  im.src = `/api/asset/${name}?t=${encodeURIComponent(TOKEN)}`;
  imgCache.set(name, im);
  return im;
}

function redraw() {
  const [W, H] = cssSize();
  ctx.clearRect(0, 0, W, H);

  if (draft.pinned) {                 // правим — на кадре только своё
    for (const op of draft.ops) drawOp(op, W, H);
    if (stroke) drawOp(stroke, W, H);
    const cur = selOp != null ? draft.ops[selOp] : null;
    if (cur) drawHandles(cur, W, H);
    return;
  }

  for (const [c, alpha] of liveList(vid.currentTime || 0)) {
    ctx.globalAlpha = c.id === sel ? 1 : alpha;
    for (const op of c.ops || []) drawOp(op, W, H);
  }
  const picked = selComment();        // выбранную держим, пока на неё смотрят
  if (picked && !liveList(vid.currentTime || 0).some(([c]) => c.id === picked.id)) {
    ctx.globalAlpha = 1;
    for (const op of picked.ops || []) drawOp(op, W, H);
  }
  ctx.globalAlpha = 1;
}

function drawOp(op, W, H) {
  const sw = Math.max(1, (op.sw || swRel) * H);
  ctx.save();
  ctx.strokeStyle = op.color || color;
  ctx.fillStyle = op.color || color;
  ctx.lineWidth = sw;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (op.type === "image") {
    const im = assetImg(op.asset);
    if (im.complete && im.naturalWidth) {
      const w = op.w * W, h = op.h * H;
      ctx.translate(op.x * W, op.y * H);
      ctx.rotate(((op.rot || 0) * Math.PI) / 180);
      ctx.drawImage(im, -w / 2, -h / 2, w, h);
    }
  } else if (op.type === "rect") {
    ctx.strokeRect(op.x * W, op.y * H, op.w * W, op.h * H);
  } else if (op.type === "path") {
    const pts = op.pts || [];
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * W, pts[0][1] * H, sw / 2, 0, 7);
      ctx.fill();
    } else if (pts.length > 1) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W, pts[i][1] * H);
      ctx.stroke();
    }
  } else if (op.type === "arrow") {
    const x1 = op.x1 * W, y1 = op.y1 * H, x2 = op.x2 * W, y2 = op.y2 * H;
    const head = Math.max(sw * 3.5, 6), a = Math.atan2(y2 - y1, x2 - x1), sp = 0.4538;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2 - head * 0.9 * Math.cos(a), y2 - head * 0.9 * Math.sin(a));
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(a - sp), y2 - head * Math.sin(a - sp));
    ctx.lineTo(x2 - head * Math.cos(a + sp), y2 - head * Math.sin(a + sp));
    ctx.closePath();
    ctx.fill();
  } else if (op.type === "text") {
    const size = (op.size || 0.05) * H;
    ctx.font = `600 ${size}px -apple-system, "Arial Unicode MS", Arial, sans-serif`;
    ctx.textBaseline = "top";
    ctx.lineWidth = Math.max(2, size / 10);
    ctx.strokeStyle = "rgba(0,0,0,.9)";
    String(op.value || "").split("\n").forEach((line, i) => {
      const y = op.y * H + i * size * 1.25;
      ctx.strokeText(line, op.x * W, y);
      ctx.fillText(line, op.x * W, y);
    });
  }
  ctx.restore();
}

/* ------------------------------------------------------------------ картинка: рамка */

function opCorners(op, W, H) {
  const cx = op.x * W, cy = op.y * H, w = op.w * W, h = op.h * H;
  const a = ((op.rot || 0) * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
  const to = (lx, ly) => [cx + lx * ca - ly * sa, cy + lx * sa + ly * ca];
  return {
    c: [to(-w / 2, -h / 2), to(w / 2, -h / 2), to(w / 2, h / 2), to(-w / 2, h / 2)],
    topMid: to(0, -h / 2),
    rot: to(0, -h / 2 - 26),
    center: [cx, cy],
  };
}

/* Ручки по типу пометки: у стрелки — концы, у рамки — углы, у картинки —
   углы и поворот. Карандаш и текст ручек не имеют, их просто таскают. */
function handlesOf(op, W, H) {
  if (op.type === "image") {
    const g = opCorners(op, W, H);
    return [{ id: "rot", mode: "rot", p: g.rot },
            ...g.c.map((p, i) => ({ id: i, mode: "scale", p }))];
  }
  if (op.type === "arrow") {
    return [{ id: "a", mode: "pt", p: [op.x1 * W, op.y1 * H] },
            { id: "b", mode: "pt", p: [op.x2 * W, op.y2 * H] }];
  }
  if (op.type === "rect") {
    const x0 = op.x * W, y0 = op.y * H, x1 = x0 + op.w * W, y1 = y0 + op.h * H;
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
      .map((p, i) => ({ id: i, mode: "corner", p }));
  }
  return [];
}

function bboxOf(op, W, H) {
  if (op.type === "path") {
    const xs = (op.pts || []).map(p => p[0] * W), ys = (op.pts || []).map(p => p[1] * H);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  if (op.type === "text") {
    const s = (op.size || 0.05) * H;
    const lines = String(op.value || "").split("\n");
    const w = s * 0.62 * Math.max(...lines.map(l => l.length));
    return [op.x * W, op.y * H, op.x * W + w, op.y * H + s * 1.25 * lines.length];
  }
  return null;
}

function drawHandles(op, W, H) {
  ctx.save();
  const dot = (p, r) => {
    ctx.beginPath();
    ctx.arc(p[0], p[1], r, 0, 7);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.strokeStyle = "rgba(0,0,0,.35)";
    ctx.lineWidth = 1;
    ctx.stroke();
  };

  if (op.type === "image") {
    const g = opCorners(op, W, H);
    ctx.strokeStyle = "rgba(255,255,255,.9)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(g.c[0][0], g.c[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(g.c[i][0], g.c[i][1]);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(g.topMid[0], g.topMid[1]);
    ctx.lineTo(g.rot[0], g.rot[1]);
    ctx.stroke();
  } else {
    const b = bboxOf(op, W, H);
    if (b) {                       // у карандаша и текста показываем габарит
      ctx.strokeStyle = "rgba(255,255,255,.5)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(b[0] - 5, b[1] - 5, b[2] - b[0] + 10, b[3] - b[1] + 10);
      ctx.setLineDash([]);
    }
  }
  for (const h of handlesOf(op, W, H)) dot(h.p, h.mode === "rot" ? 5.5 : 4.5);
  ctx.restore();
}

const near = (px, py, p, r) => Math.hypot(px - p[0], py - p[1]) <= r;

/* захват указателя — вещь необязательная: если браузер его не даёт,
   штрих всё равно должен дорисоваться, а не оборваться исключением */
function capture(e) {
  try { cv.setPointerCapture(e.pointerId); } catch (_) {}
}

function insideImage(op, px, py, W, H) {
  const cx = op.x * W, cy = op.y * H;
  const a = -((op.rot || 0) * Math.PI) / 180;
  const dx = px - cx, dy = py - cy;
  const lx = dx * Math.cos(a) - dy * Math.sin(a);
  const ly = dx * Math.sin(a) + dy * Math.cos(a);
  return Math.abs(lx) <= (op.w * W) / 2 && Math.abs(ly) <= (op.h * H) / 2;
}

/* ------------------------------------------------------------------ композер */

function pin() {
  if (draft.pinned) return draft;
  if (S.review && S.review.status === "submitted") {
    toast("Ревью отправлено — сначала «Вернуться к правкам»");
    return null;
  }
  vid.pause();
  draft.t = rangeIn != null ? rangeIn : snap(vid.currentTime);
  draft.t_out = rangeIn != null && rangeOut != null ? rangeOut : null;
  draft.frame = frameOf(draft.t);
  draft.pinned = true;
  sel = null;
  paintComposer();
  renderList();
  return draft;
}

function resetDraft() {
  draft = newDraft();
  selOp = null;
  stroke = null;
  txt.value = "";
  // отпускаем поле: иначе пробел после отправки печатается, а не продолжает ролик
  if (document.activeElement === txt) txt.blur();
  autoGrow();
  paintComposer();
  redraw();
}

function autoGrow() {
  txt.style.height = "auto";
  txt.style.height = Math.min(140, txt.scrollHeight) + "px";
}

function paintComposer() {
  const t = draft.pinned ? draft.t : vid.currentTime || 0;
  $("comp-tc").textContent =
    fmtTc(frameOf(t)) +
    (draft.pinned && draft.t_out != null ? " → " + fmtTc(frameOf(draft.t_out)) : "");
  const n = draft.ops.length;
  const bits = [];
  if (draft.cid) bits.push("правим");
  if (n) bits.push(`${n} ${plural(n, "пометка", "пометки", "пометок")}`);
  $("comp-state").textContent = bits.join(" · ");
  $("composer").classList.toggle("pinned", draft.pinned);
  $("comp-cancel").classList.toggle("hidden", !draft.pinned);
}

async function saveDraft() {
  const text = txt.value.trim();
  if (!draft.pinned || (!text && !draft.ops.length)) return;
  // снимок и сброс ДО сети: композер освобождается сразу, и повторный
  // вызов (например из tick) уже ничего не отправит
  const d = draft;
  resetDraft();
  clearRange();
  const body = JSON.stringify({ t: d.t, t_out: d.t_out, text, ops: d.ops });
  const r = d.cid
    ? await api("/api/comments/" + d.cid, { method: "PATCH", body })
    : await api("/api/comments", { method: "POST", body });
  if (!r.ok) {                       // не потеряли: возвращаем в композер
    draft = d;
    txt.value = text;
    autoGrow();
    paintComposer();
    redraw();
    txt.focus();
    toast("Не сохранилось");
    return;
  }
  await load();
  toast("Сохранено");
}

/* Правка живёт ровно на одном кадре. Как только плейхед ушёл с него —
   закрываем её, иначе следующая пометка улетит на чужой кадр: именно
   так «загогулина рисовалась на одном кадре, а оказывалась на другом». */
function closeIfFrameChanged() {
  if (!draft.pinned || stroke || drag) return false;
  if (draft.frame === frameOf(vid.currentTime || 0)) return false;
  if (txt.value.trim() || draft.ops.length) saveDraft();
  else resetDraft();
  return true;
}

function editComment(cid) {
  const c = ((S.review || {}).comments || []).find((x) => x.id === cid);
  if (!c) return;
  draft = {
    cid,
    t: c.t,
    frame: c.frame != null ? c.frame : frameOf(c.t),
    t_out: c.t_out ?? null,
    ops: JSON.parse(JSON.stringify(c.ops || [])),
    pinned: true,
  };
  sel = cid;
  selAt = performance.now();
  selOp = null;
  txt.value = c.text || "";
  autoGrow();
  seekFrame(frameOf(c.t));
  paintComposer();
  renderList();
  redraw();
  txt.focus();
}

async function selectCard(cid) {
  // ничего не теряем: начатый комментарий уходит в сохранение
  if (draft.pinned && (txt.value.trim() || draft.ops.length)) await saveDraft();
  const c = ((S.review || {}).comments || []).find((x) => x.id === cid);
  if (!c) return;
  sel = cid;
  selAt = performance.now();
  selOp = null;
  seekFrame(frameOf(c.t));
  renderList();
  renderPins();
  redraw();
}

/* ------------------------------------------------------------------ рисование */

cv.addEventListener("pointerdown", (e) => {
  const [W, H] = cssSize();
  const [px, py] = pxPt(e);

  if (tool === "select") {
    const [nx, ny] = normPt(e);
    if (!draft.pinned) {
      // ткнули в пометку сохранённой правки — открываем её на редактирование
      for (const [c] of liveList(vid.currentTime || 0).reverse()) {
        if ((c.ops || []).some((op) => hitOp(op, nx, ny, W, H))) {
          e.preventDefault();
          return editComment(c.id);
        }
      }
      return;
    }
    const grab = (i) => {
      const h = handlesOf(draft.ops[i], W, H)
        .find((h) => near(px, py, h.p, h.mode === "rot" ? 13 : 11));
      if (!h) return false;
      selOp = i;
      redraw();
      beginDrag(e, h.mode, i, px, py, h.id);
      return true;
    };

    if (selOp != null && draft.ops[selOp] && grab(selOp)) return;  // своя ручка в приоритете
    for (let i = draft.ops.length - 1; i >= 0; i--) {
      // ручка перехватывает сразу, без предварительного выделения:
      // ткнул в конец стрелки — тянешь конец, а не всю стрелку
      if (grab(i)) return;
      if (hitOp(draft.ops[i], nx, ny, W, H)) {
        selOp = i;
        redraw();
        return beginDrag(e, "move", i, px, py);
      }
    }
    selOp = null;
    redraw();
    return;
  }

  e.preventDefault();
  vid.pause();
  closeIfFrameChanged();   // рисуем на другом кадре — прошлая правка закрывается
  if (!pin()) return;
  const [x, y] = normPt(e);

  if (tool === "eraser") {
    for (let i = draft.ops.length - 1; i >= 0; i--) {
      if (hitOp(draft.ops[i], x, y, W, H)) { draft.ops.splice(i, 1); break; }
    }
    selOp = null;
    redraw();
    paintComposer();
    return;
  }
  if (tool === "text") return placeText(e, x, y);

  capture(e);
  if (tool === "pencil") stroke = { type: "path", pts: [[x, y]], color, sw: swRel };
  if (tool === "rect") stroke = { type: "rect", x, y, w: 0, h: 0, color, sw: swRel, _ax: x, _ay: y };
  if (tool === "arrow") stroke = { type: "arrow", x1: x, y1: y, x2: x, y2: y, color, sw: swRel };
  redraw();
});

/* курсор подсказывает, что под указателем можно взять */
cv.addEventListener("pointermove", (e) => {
  if (drag || stroke || tool !== "select") return;
  const [W, H] = cssSize(), [px, py] = pxPt(e), [nx, ny] = normPt(e);
  const cur = draft.pinned && selOp != null ? draft.ops[selOp] : null;
  let c = "default";
  if (cur && handlesOf(cur, W, H).some((h) => near(px, py, h.p, 11))) c = "crosshair";
  else if (draft.pinned && draft.ops.some((op) => hitOp(op, nx, ny, W, H))) c = "move";
  else if (!draft.pinned && liveList(vid.currentTime || 0)
             .some(([q]) => (q.ops || []).some((op) => hitOp(op, nx, ny, W, H)))) c = "pointer";
  cv.style.cursor = c;
});

window.addEventListener("pointermove", (e) => {
  if (drag) return moveDrag(e);
  if (!stroke) return;
  const [x, y] = normPt(e);
  if (stroke.type === "path") {
    const [W, H] = cssSize();
    const last = stroke.pts[stroke.pts.length - 1];
    if (Math.hypot((x - last[0]) * W, (y - last[1]) * H) < 2) return;  // прореживаем
    stroke.pts.push([x, y]);
  } else if (stroke.type === "rect") {
    stroke.x = Math.min(stroke._ax, x);
    stroke.y = Math.min(stroke._ay, y);
    stroke.w = Math.abs(x - stroke._ax);
    stroke.h = Math.abs(y - stroke._ay);
  } else if (stroke.type === "arrow") {
    stroke.x2 = x;
    stroke.y2 = y;
  }
  redraw();
});

function endStroke() {
  if (drag) { drag = null; return; }
  if (!stroke) return;
  const op = stroke;
  stroke = null;
  const [W, H] = cssSize();
  const big = op.type === "rect"
    ? op.w * W > 4 && op.h * H > 4
    : op.type === "arrow"
    ? Math.hypot((op.x2 - op.x1) * W, (op.y2 - op.y1) * H) > 8
    : (op.pts || []).length >= 1;
  if (big) {
    delete op._ax;
    delete op._ay;
    draft.ops.push(op);
    txt.focus();   // пометка поставлена — сразу можно писать, без лишнего клика
  }
  redraw();
  paintComposer();
}

/* слушаем на окне, а не на канвасе: иначе отпускание кнопки за краем
   кадра не доходит, штрих повисает недорисованным и теряется */
window.addEventListener("pointerup", endStroke);
window.addEventListener("pointercancel", endStroke);

function placeText(e, x, y) {
  textinput.style.left = e.clientX + "px";
  textinput.style.top = e.clientY + "px";
  textinput.value = "";
  textinput.classList.remove("hidden");
  textinput.focus();
  const commit = (ok) => {
    textinput.classList.add("hidden");
    textinput.onkeydown = textinput.onblur = null;
    const v = textinput.value.trim();
    if (ok && v) {
      draft.ops.push({ type: "text", x, y, value: v, size: Math.max(0.028, swRel * 9), color });
      redraw();
      paintComposer();
    }
  };
  textinput.onkeydown = (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") { ev.preventDefault(); commit(true); }
    if (ev.key === "Escape") { ev.preventDefault(); commit(false); }
  };
  textinput.onblur = () => commit(true);
}

function hitOp(op, x, y, W, H) {
  const px = x * W, py = y * H, tol = Math.max(9, (op.sw || swRel) * H * 1.6);
  if (op.type === "image") return insideImage(op, px, py, W, H);
  if (op.type === "rect") {
    const x0 = op.x * W, y0 = op.y * H, x1 = x0 + op.w * W, y1 = y0 + op.h * H;
    return px > Math.min(x0, x1) - tol && px < Math.max(x0, x1) + tol &&
           py > Math.min(y0, y1) - tol && py < Math.max(y0, y1) + tol;
  }
  if (op.type === "path") {
    return (op.pts || []).some(([ax, ay]) => Math.hypot(ax * W - px, ay * H - py) < tol);
  }
  if (op.type === "arrow") {
    const ax = op.x1 * W, ay = op.y1 * H, bx = op.x2 * W, by = op.y2 * H;
    const L = Math.hypot(bx - ax, by - ay) || 1;
    const u = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / (L * L)));
    return Math.hypot(px - (ax + u * (bx - ax)), py - (ay + u * (by - ay))) < tol;
  }
  if (op.type === "text") {
    const s = (op.size || 0.05) * H;
    const lines = String(op.value || "").split("\n");
    const wide = s * 0.62 * Math.max(...lines.map((l) => l.length));
    return px > op.x * W - tol && px < op.x * W + wide + tol &&
           py > op.y * H - tol && py < op.y * H + s * 1.25 * lines.length + tol;
  }
  return false;
}

/* ------------------------------------------------------------------ картинка из буфера */

const clamp01 = (v) => Math.min(1, Math.max(0, v));

function beginDrag(e, mode, idx, px, py, id) {
  const op = draft.ops[idx];
  capture(e);
  drag = { mode, idx, id, px, py, start: JSON.parse(JSON.stringify(op)) };
  if (op.type === "image") {
    const g = opCorners(op, cssSize()[0], cssSize()[1]);
    drag.cx = g.center[0];
    drag.cy = g.center[1];
    drag.d0 = Math.max(1, Math.hypot(px - drag.cx, py - drag.cy));
    drag.a0 = Math.atan2(py - drag.cy, px - drag.cx);
  }
}

/* сдвиг пометки целиком — у каждого типа свои координаты */
function applyMove(op, s, dx, dy) {
  if (op.type === "path") {
    op.pts = (s.pts || []).map(([x, y]) => [clamp01(x + dx), clamp01(y + dy)]);
  } else if (op.type === "arrow") {
    op.x1 = clamp01(s.x1 + dx); op.y1 = clamp01(s.y1 + dy);
    op.x2 = clamp01(s.x2 + dx); op.y2 = clamp01(s.y2 + dy);
  } else {
    op.x = s.x + dx;
    op.y = s.y + dy;
  }
}

function moveDrag(e) {
  const op = draft.ops[drag.idx];
  if (!op) { drag = null; return; }
  const [W, H] = cssSize();
  const [px, py] = pxPt(e);
  const dx = (px - drag.px) / W, dy = (py - drag.py) / H;
  const s = drag.start;

  if (drag.mode === "move") {
    applyMove(op, s, dx, dy);
  } else if (drag.mode === "pt") {
    if (drag.id === "a") { op.x1 = clamp01(s.x1 + dx); op.y1 = clamp01(s.y1 + dy); }
    else { op.x2 = clamp01(s.x2 + dx); op.y2 = clamp01(s.y2 + dy); }
  } else if (drag.mode === "corner") {
    // противоположный угол стоит на месте
    const c = [[s.x, s.y], [s.x + s.w, s.y], [s.x + s.w, s.y + s.h], [s.x, s.y + s.h]];
    const fix = c[(drag.id + 2) % 4];
    const nx = clamp01(c[drag.id][0] + dx), ny = clamp01(c[drag.id][1] + dy);
    op.x = Math.min(fix[0], nx);
    op.y = Math.min(fix[1], ny);
    op.w = Math.abs(nx - fix[0]);
    op.h = Math.abs(ny - fix[1]);
  } else if (drag.mode === "scale") {
    const k = Math.max(0.05, Math.hypot(px - drag.cx, py - drag.cy) / drag.d0);
    op.w = Math.min(4, s.w * k);
    op.h = Math.min(4, s.h * k);
  } else if (drag.mode === "rot") {
    const a = Math.atan2(py - drag.cy, px - drag.cx);
    let deg = (s.rot || 0) + ((a - drag.a0) * 180) / Math.PI;
    if (e.shiftKey) deg = Math.round(deg / 15) * 15;   // Shift — шаг 15°
    op.rot = deg;
  }
  redraw();
}

async function placeImage(blob) {
  if (!pin()) return;
  toast("Загружаю картинку…");
  const r = await api("/api/assets", { method: "POST", body: blob });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    toast(err.error || "Картинку не принял");
    return;
  }
  const { asset, w, h } = await r.json();
  // ширина 38% кадра; высоту считаем так, чтобы пропорции не поехали
  const wN = 0.38;
  const hN = wN * (S.w / S.h) * (h / w);
  draft.ops.push({ type: "image", asset, x: 0.5, y: 0.5, w: wN, h: hN, rot: 0 });
  selOp = draft.ops.length - 1;
  setTool("select");
  assetImg(asset);
  paintComposer();
  redraw();
  toast("Тяни за угол — масштаб, за верхнюю ручку — поворот");
}

document.addEventListener("paste", async (e) => {
  const dt = e.clipboardData;
  if (!dt) return;
  const item = [...(dt.items || [])].find(
    (i) => i.kind === "file" && (i.type || "").startsWith("image/")
  );
  if (item) {
    e.preventDefault();
    const f = item.getAsFile();
    if (f) await placeImage(f);
    return;
  }
  const text = (dt.getData("text/plain") || "").trim();
  if (!text) return;
  if (document.activeElement === txt) {   // в поле — пусть вставляет браузер
    pin();
    setTimeout(autoGrow, 0);
    return;
  }
  e.preventDefault();
  if (!pin()) return;
  txt.value = txt.value ? txt.value + "\n" + text : text;
  autoGrow();
  txt.focus();
});

/* ------------------------------------------------------------------ отрисовка UI */

function paint() {
  const r = S.review, src = r.source || {}, pb = S.playback || {};
  stage.style.setProperty("--ar", `${S.w}/${S.h}`);
  $("ttl").textContent = r.title || r.id;
  $("meta").textContent = [
    `${src.width}×${src.height}`,
    `${(+src.fps || 0).toFixed(3).replace(/\.?0+$/, "")} fps`,
    fmtDur(S.dur),
  ].join(" · ");

  const sent = r.status === "submitted";
  const n = (r.comments || []).length;
  const st = $("status");
  st.textContent = sent
    ? "отправлено агенту"
    : n ? `${n} ${plural(n, "правка", "правки", "правок")}` : "";
  st.className = "status" + (sent ? " sent" : "");
  const sb = $("btn-submit");
  sb.textContent = sent ? "Вернуться к правкам" : "Отправить агенту";
  sb.className = sent ? "send ghost-send" : "send";

  const gate = $("gate");
  if (pb.state === "ready") {
    gate.classList.add("hidden");
    if (!vid.src.includes("/media/video")) {
      vid.src = "/media/video?t=" + encodeURIComponent(TOKEN);
    }
  } else {
    gate.classList.remove("hidden");
    $("gate-msg").textContent = pb.state === "failed"
      ? "ffmpeg не смог подготовить видео" : "Готовим видео для браузера";
    $("gate-bar").style.width = Math.round((pb.progress || 0) * 100) + "%";
    $("gate-sub").textContent = pb.state === "failed"
      ? (pb.error || "").split("\n").slice(-1)[0]
      : `${src.vcodec || ""} → h264 · ${Math.round((pb.progress || 0) * 100)}%`;
  }

  // список трогаем только когда он правда изменился, иначе миниатюры мигают
  const sig = r.status + "|" + (r.comments || [])
    .map((c) => `${c.id}:${c.updated_at}:${c.done}`).join(",");
  if (sig !== lastSig) {
    lastSig = sig;
    renderList();
    renderPins();
    if (!draft.pinned) redraw();
  }
  fitCanvas();
  tick();
}

function renderList() {
  const cs = ((S.review || {}).comments || []).slice();
  $("count").textContent = cs.length || "";
  if (!cs.length) {
    list.innerHTML =
      `<div class="empty">Останови видео и напиши комментарий внизу.<br>` +
      `Или рисуй прямо по кадру — ⌘V вставит картинку.</div>`;
    return;
  }
  list.innerHTML = "";
  cs.forEach((c, i) => {
    const card = document.createElement("div");
    card.dataset.cid = c.id;
    card.className = "card" + (c.id === sel ? " sel" : "") + (c.done ? " done" : "");
    card.innerHTML = `
      <div class="card-top">
        <span class="tc">${i + 1} · ${c.tc}${c.tc_out ? " → " + c.tc_out : ""}</span>
        <span class="grow"></span>
        <span class="card-acts">
          <button data-act="done" data-icon="${c.done ? "check" : "circle"}" title="Решено"></button>
          <button data-act="edit" data-icon="square-pen" title="Править"></button>
          <button data-act="del" data-icon="trash-2" title="Удалить"></button>
        </span>
      </div>
      <div class="card-txt"></div>
      <div class="card-marks"></div>`;
    card.querySelector(".card-txt").textContent = c.text || "";
    card.querySelector(".card-marks").textContent = opsLabel(c.ops);
    card.onclick = (e) => {
      const btn = e.target.closest("button[data-act]");
      const act = btn && btn.dataset.act;
      if (act === "del") { e.stopPropagation(); return delComment(c.id); }
      if (act === "edit") { e.stopPropagation(); return editComment(c.id); }
      if (act === "done") {
        e.stopPropagation();
        return api("/api/comments/" + c.id, {
          method: "PATCH", body: JSON.stringify({ done: !c.done }),
        }).then(load);
      }
      selectCard(c.id);
    };
    paintIcons(card);
    list.appendChild(card);
  });
}

/* Словами, что нарисовано на кадре. Миниатюра кадра тут не нужна:
   она съедает всю колонку правок, а сам кадр виден по клику на карточку. */
function opsLabel(ops) {
  const n = {};
  for (const o of ops || []) n[o.type] = (n[o.type] || 0) + 1;
  const parts = [];
  const say = (k, one, few, many) =>
    n[k] && parts.push(n[k] > 1 ? `${n[k]} ${plural(n[k], one, few, many)}` : one);
  say("rect", "выделение области", "выделения области", "выделений области");
  say("arrow", "стрелка", "стрелки", "стрелок");
  say("path", "рисунок от руки", "рисунка от руки", "рисунков от руки");
  say("text", "подпись", "подписи", "подписей");
  say("image", "картинка", "картинки", "картинок");
  return parts.join(" · ");
}

function renderPins() {
  const pins = $("pins");
  pins.innerHTML = "";
  if (!S.dur) return;
  for (const c of (S.review || {}).comments || []) {
    const d = document.createElement("div");
    d.className = "pin" + (c.done ? " done" : "") + (c.id === sel ? " sel" : "");
    d.style.left = (c.t / S.dur) * 100 + "%";
    d.title = `${c.tc} ${(c.text || "").slice(0, 60)}`;
    d.onclick = (e) => { e.stopPropagation(); selectCard(c.id); };
    pins.appendChild(d);
  }
}

async function delComment(cid) {
  if (!confirm("Удалить этот комментарий?")) return;
  await api("/api/comments/" + cid, { method: "DELETE" });
  if (sel === cid) sel = null;
  if (draft.cid === cid) resetDraft();
  await load();
}

function tick() {
  closeIfFrameChanged();
  // выбранную пометку отпускаем, когда с неё уехали (с запасом на саму перемотку)
  if (sel && performance.now() - selAt > 1200) {
    const c = selComment();
    const t = vid.currentTime || 0;
    if (!c || t < c.t - 0.05 || t > (c.t_out != null ? c.t_out : c.t) + HOLD) {
      sel = null;
      renderList();
      renderPins();
    }
  }
  const f = frameOf(vid.currentTime || 0);
  // часы:минуты:секунды отдельно от кадров: подпись «кадр N» обычным шрифтом
  // меняла ширину по десять раз в секунду и трясла всю панель
  const s = fmtTc(f);
  $("tc-main").textContent = s.slice(0, 8);
  $("tc-f").textContent = s.slice(8);
  if (!draft.pinned) $("comp-tc").textContent = fmtTc(f);
  if (S.dur) {
    const p = Math.min(100, ((vid.currentTime || 0) / S.dur) * 100);
    $("played").style.width = p + "%";
    $("head").style.left = p + "%";
  }
  paintPlay();
}

/* Пока идёт плейхед, набор видимых пометок меняется сам — держим отдельный
   кадровый цикл и перерисовываем только когда он правда изменился. */
let lastOverlay = "";

function overlayKey() {
  if (draft.pinned) return `d${draft.ops.length}${stroke ? "s" : ""}${selOp}`;
  return liveList(vid.currentTime || 0)
    .map(([c, a]) => `${c.id}:${Math.round(a * 20)}`).join(",") + "|" + sel;
}

function paintLiveCards() {
  const ids = new Set(liveList(vid.currentTime || 0).map(([c]) => c.id));
  for (const el of list.children) {
    if (el.dataset.cid) el.classList.toggle("live", ids.has(el.dataset.cid));
  }
}

function overlayFrame() {
  const key = overlayKey();
  if (key !== lastOverlay) {
    lastOverlay = key;
    redraw();
    paintLiveCards();
  }
  requestAnimationFrame(overlayFrame);
}

let lastPlayIcon = "";
function paintPlay() {
  const n = vid.paused ? "play" : "pause";
  if (n === lastPlayIcon) return;      // tick идёт 8 раз в секунду, зря DOM не трогаем
  lastPlayIcon = n;
  $("btn-play").innerHTML = icon(n);
}

let toastTimer = null;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 1800);
}

/* ------------------------------------------------------------------ диапазон */

function setRange(which) {
  const t = snap(vid.currentTime);
  if (which === "in") rangeIn = t; else rangeOut = t;
  if (rangeIn != null && rangeOut != null && rangeOut < rangeIn) {
    [rangeIn, rangeOut] = [rangeOut, rangeIn];
  }
  if (draft.pinned) {
    if (rangeIn != null) draft.t = rangeIn;
    draft.t_out = rangeOut;
    paintComposer();
  }
  paintRange();
}

function clearRange() { rangeIn = rangeOut = null; paintRange(); }

function paintRange() {
  const el = $("range");
  if (rangeIn == null || rangeOut == null || !S.dur) { el.classList.add("hidden"); return; }
  el.classList.remove("hidden");
  el.style.left = (rangeIn / S.dur) * 100 + "%";
  el.style.width = ((rangeOut - rangeIn) / S.dur) * 100 + "%";
}

/* ------------------------------------------------------------------ шаттл */

function stopReverse() {
  if (revRAF) cancelAnimationFrame(revRAF);
  revRAF = null;
  revRate = 0;
}

function reverse(rate) {
  stopReverse();
  vid.pause();
  revRate = rate;
  let last = performance.now();
  const step = (now) => {
    const dt = (now - last) / 1000;
    last = now;
    const t = vid.currentTime - dt * revRate;
    if (t <= 0) { vid.currentTime = 0; stopReverse(); return; }
    vid.currentTime = t;
    revRAF = requestAnimationFrame(step);
  };
  revRAF = requestAnimationFrame(step);
}

/* ------------------------------------------------------------------ скорость */

const RATES = [0.25, 0.5, 1, 1.5, 2, 4];
const fmtRate = (r) =>
  (Number.isInteger(r) ? r.toFixed(1) : String(r)).replace(".", ",") + "×";
let rate = 1;

(function buildRates() {
  const sel = $("rate");
  for (const r of RATES) {
    const o = document.createElement("option");
    o.value = String(r);
    o.textContent = fmtRate(r);
    sel.appendChild(o);
  }
  sel.value = "1";
  sel.onchange = () => { setRate(+sel.value); sel.blur(); };
})();

function setRate(r) {
  rate = RATES.includes(r) ? r : 1;
  const sel = $("rate");
  sel.value = String(rate);
  sel.classList.toggle("fast", rate !== 1);
  vid.playbackRate = rate;
}

function shuttle(dir) {
  if (dir === 0) { stopReverse(); vid.pause(); setRate(1); return; }
  if (dir > 0) {
    stopReverse();
    if (!vid.paused) setRate(RATES[Math.min(RATES.length - 1, RATES.indexOf(rate) + 1)]);
    vid.playbackRate = rate;
    vid.play();
  } else {
    reverse(revRate ? Math.min(8, revRate * 2) : 1);
  }
}

function togglePlay() {
  stopReverse();
  vid.playbackRate = rate;
  vid.paused ? vid.play() : vid.pause();
}

/* ------------------------------------------------------------------ инструменты */

function setTool(t) {
  tool = t;
  for (const b of document.querySelectorAll("#toolbtns button")) {
    b.classList.toggle("on", b.dataset.tool === t);
  }
  cv.className = t === "select" ? "pick" : "draw";
  if (t !== "select") { vid.pause(); selOp = null; redraw(); }
}

(function buildColors() {
  const box = $("colors");
  COLORS.forEach((c) => {
    const b = document.createElement("button");
    b.className = "swatch" + (c === color ? " on" : "");
    b.style.background = c;
    b.style.color = c;
    b.dataset.color = c;
    b.onclick = () => {
      color = c;
      for (const s of box.children) s.classList.toggle("on", s.dataset.color === c);
    };
    box.appendChild(b);
  });
})();

/* ------------------------------------------------------------------ события */

document.querySelectorAll("#toolbtns button").forEach((b) => {
  b.onclick = () => setTool(b.dataset.tool);
});
$("sw").oninput = (e) => { swRel = (+e.target.value || 4) / 800; };
$("btn-play").onclick = togglePlay;
$("btn-undo").onclick = () => {
  if (draft.pinned && draft.ops.pop()) { selOp = null; redraw(); paintComposer(); }
};
$("btn-clear").onclick = () => {
  if (draft.pinned) { draft.ops = []; selOp = null; redraw(); paintComposer(); }
};
$("comp-cancel").onclick = () => { clearRange(); resetDraft(); };
txt.addEventListener("input", () => { if (txt.value) pin(); autoGrow(); });

$("btn-submit").onclick = async () => {
  if (S.review.status === "submitted") {
    await api("/api/reopen", { method: "POST" });
    return load();
  }
  if (draft.pinned) await saveDraft();
  if (!((S.review.comments || []).length) &&
      !confirm("Комментариев нет. Всё равно отправить?")) return;
  const r = await api("/api/submit", { method: "POST" });
  await load();
  if (r.ok) toast("Правки у агента — окно можно закрыть");
};

track.addEventListener("pointerdown", (e) => {
  const scrub = (ev) => {
    const r = track.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    seekFrame(frameOf(p * S.dur));
  };
  scrub(e);
  const move = (ev) => scrub(ev);
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
});

vid.addEventListener("timeupdate", tick);
vid.addEventListener("seeked", tick);
vid.addEventListener("play", tick);
vid.addEventListener("pause", tick);
vid.addEventListener("loadedmetadata", () => { fitCanvas(); tick(); });
window.addEventListener("resize", fitCanvas);
// панель управления может перенестись на вторую строку и отъесть высоту —
// событие resize на это не приходит, поэтому следим за самой областью
new ResizeObserver(() => fitCanvas()).observe(stage.parentElement);

/* Клавиатура. Главное правило: печатать комментарий можно В ЛЮБОЙ момент —
   остановил ролик и сразу пишешь, без кликов и без «M». Поэтому голые буквы
   хоткеями не бывают: всё, что печатается, уходит в поле комментария, а
   команды висят на ⌃ (или ⌥) и Shift. Хоткеи ловим по e.code — физической
   клавише, — поэтому они одинаково работают в русской, английской и любой
   другой раскладке.

   Shift+буква хоткеем не делаем сознательно: это заглавная буква, с неё
   начинается половина комментариев. */

const TOOL_BY_CODE = { KeyV: "select", KeyB: "pencil", KeyR: "rect", KeyA: "arrow", KeyT: "text", KeyE: "eraser" };

function stepRate(dir) {
  const i = Math.max(0, RATES.indexOf(rate));
  setRate(RATES[Math.max(0, Math.min(RATES.length - 1, i + dir))]);
  toast("Скорость " + fmtRate(rate));
}

// Символ, нажатый вне поля, допечатываем в комментарий: фокус туда, буква
// в конец (или на место выделения, если курсор уже был в поле).
function typeIntoComment(ch) {
  if (!pin()) return;
  const focused = document.activeElement === txt;
  txt.focus();
  const a = focused ? txt.selectionStart : txt.value.length;
  const b = focused ? txt.selectionEnd : txt.value.length;
  txt.setRangeText(ch, a, b, "end");
  txt.dispatchEvent(new Event("input", { bubbles: true }));
}

function deleteSelectedOp() {
  if (!(draft.pinned && selOp != null)) return false;
  draft.ops.splice(selOp, 1);
  selOp = null;
  redraw();
  paintComposer();
  return true;
}

// Кнопка после клика держит фокус — и пробел потом «нажимал» бы её ещё раз
// вместо плей-паузы. Отпускаем фокус сразу.
document.addEventListener("click", (e) => {
  const b = e.target.closest && e.target.closest("button");
  if (b) b.blur();
});

document.addEventListener("keydown", (e) => {
  if (e.isComposing || e.target === textinput) return;   // текст на кадре — свой обработчик
  // выпадашка скорости или ползунок толщины не должны съедать печать
  if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) e.target.blur();

  const inTxt = e.target === txt;
  const empty = !txt.value;
  const cmd = e.metaKey || e.ctrlKey;
  const ctrl = e.ctrlKey && !e.metaKey;      // ⌃ на Mac браузеру не нужен и печати не мешает
  const alt = e.altKey && !cmd;              // ⌥ — запасной вариант того же
  const code = e.code;

  // --- ⌘ — системное: отмена пометки, сохранить
  if (e.metaKey && code === "KeyZ") {
    if (draft.pinned && draft.ops.length) {
      e.preventDefault();
      draft.ops.pop(); selOp = null; redraw(); paintComposer();
    }
    return;                                  // пометок нет — браузер отменит текст
  }
  if (cmd && e.key === "Enter") { e.preventDefault(); return saveDraft(); }

  // --- ⌃/⌥ + клавиша — команды, работают всегда, даже посреди текста
  if (ctrl || alt) {
    if (TOOL_BY_CODE[code]) { e.preventDefault(); return setTool(TOOL_BY_CODE[code]); }
    switch (code) {
      case "KeyJ": e.preventDefault(); return shuttle(-1);
      case "KeyK": e.preventDefault(); return shuttle(0);
      case "KeyL": e.preventDefault(); return shuttle(1);
      case "KeyI": e.preventDefault(); return e.shiftKey ? clearRange() : setRange("in");
      case "KeyO": e.preventDefault(); return e.shiftKey ? clearRange() : setRange("out");
      case "KeyM": e.preventDefault(); pin(); return txt.focus();
      case "Comma": e.preventDefault(); return stepRate(-1);
      case "Period": e.preventDefault(); return stepRate(1);
      default: break;
    }
  }
  if (cmd) return;                           // ⌘V, ⌘C и прочее — браузеру

  // --- Shift+< / Shift+> — скорость, как на YouTube. По коду клавиши,
  // поэтому и в русской раскладке (там на этих клавишах Б и Ю). Пока поле
  // пустое; когда текст уже пишется — это просто буквы.
  if (e.shiftKey && !e.altKey && (code === "Comma" || code === "Period") && empty) {
    e.preventDefault();
    return stepRate(code === "Period" ? 1 : -1);
  }

  // --- пробел: в пустом поле — плей-пауза (с пробела комментарий не начинают)
  if (code === "Space" || e.key === " ") {
    if (inTxt && !empty) return;             // посреди текста — обычный пробел
    e.preventDefault();
    return togglePlay();
  }

  if (e.key === "Enter") {
    if (inTxt) { if (!e.shiftKey) { e.preventDefault(); saveDraft(); } return; }
    e.preventDefault();
    return draft.pinned ? saveDraft() : txt.focus();
  }

  if (e.key === "Escape") {
    e.preventDefault();
    if (inTxt) {
      txt.value.trim() || draft.ops.length ? txt.blur() : (clearRange(), resetDraft());
      return;
    }
    sel = null; selOp = null;
    clearRange(); resetDraft(); renderList(); renderPins();
    return;
  }

  // --- навигация: когда текста нет (или курсор не в поле). Посреди текста
  // стрелки, Home/End и ⌫ — обычное редактирование.
  if (!(inTxt && !empty)) {
    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        return e.shiftKey ? seekFrame(frameOf(vid.currentTime - 1)) : stepFrame(-1);
      case "ArrowRight":
        e.preventDefault();
        return e.shiftKey ? seekFrame(frameOf(vid.currentTime + 1)) : stepFrame(1);
      case "Home": e.preventDefault(); return seekFrame(0);
      case "End": e.preventDefault(); return seekFrame(frameOf(S.dur) - 1);
      case "Backspace": case "Delete":
        if (deleteSelectedOp()) e.preventDefault();
        return;
      default: break;
    }
  }

  // --- всё печатное — в комментарий, где бы ни был фокус
  if (!inTxt && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    return typeIntoComment(e.key);
  }
});

/* ------------------------------------------------------------------ старт */

paintIcons();
setTool("select");
paintComposer();
autoGrow();
load();
requestAnimationFrame(overlayFrame);
setInterval(() => {
  if ((S.playback || {}).state === "building" || !draft.pinned) load();
}, 1200);
setInterval(tick, 120);
