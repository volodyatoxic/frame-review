"""Растеризация аннотаций на Pillow.

Аннотация хранится как список векторных операций в нормализованных
координатах (x по ширине, y по высоте, толщина и кегль — по высоте).
Поэтому рисовать можно в любом разрешении: смотришь прокси 720p,
рендерится по мастеру 4K, попадание один в один.

Картинки нигде не хранятся постоянно — только собираются по запросу.
"""

import hashlib
import json
import math
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from . import media
from .tc import frame_of, seek_time

SUPERSAMPLE = 2  # ImageDraw не умеет сглаживание: рисуем крупнее и ужимаем

FONT_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",  # кириллица есть
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
]

DEFAULT_COLOR = "#ff3b30"
ASSET_RE = re.compile(r"^[0-9a-f]{16}\.(png|jpg)$")


def _font(px: int) -> ImageFont.FreeTypeFont:
    px = max(8, int(px))
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, px)
            except OSError:
                continue
    return ImageFont.load_default()


def _rgba(color: str, alpha: int = 255) -> tuple:
    c = str(color or DEFAULT_COLOR).strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        c = DEFAULT_COLOR.lstrip("#")
    try:
        r, g, b = (int(c[i : i + 2], 16) for i in (0, 2, 4))
    except ValueError:
        r, g, b = (255, 59, 48)
    return (r, g, b, alpha)


def ops_hash(ops: list) -> str:
    blob = json.dumps(ops or [], sort_keys=True, ensure_ascii=False)
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:12]


def rasterize(ops: list, width: int, height: int, assets: Path = None) -> Image.Image:
    """Прозрачный слой с рисунком размером width x height."""
    ss = SUPERSAMPLE
    W, H = max(1, width * ss), max(1, height * ss)
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    for op in ops or []:
        kind = (op.get("type") or "").lower()
        color = _rgba(op.get("color"))
        sw = max(1, int(round(float(op.get("sw") or 0.004) * H)))
        try:
            if kind == "image":
                _draw_image(layer, op, W, H, assets)
            elif kind == "rect":
                x0 = float(op["x"]) * W
                y0 = float(op["y"]) * H
                x1 = x0 + float(op["w"]) * W
                y1 = y0 + float(op["h"]) * H
                d.rectangle(
                    [min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)],
                    outline=color,
                    width=sw,
                )
            elif kind in ("path", "pencil"):
                pts = [(float(x) * W, float(y) * H) for x, y in op.get("pts") or []]
                if len(pts) == 1:
                    r = sw / 2.0
                    x, y = pts[0]
                    d.ellipse([x - r, y - r, x + r, y + r], fill=color)
                elif len(pts) > 1:
                    d.line(pts, fill=color, width=sw, joint="curve")
                    r = sw / 2.0
                    for x, y in (pts[0], pts[-1]):  # круглые концы
                        d.ellipse([x - r, y - r, x + r, y + r], fill=color)
            elif kind == "arrow":
                x1, y1 = float(op["x1"]) * W, float(op["y1"]) * H
                x2, y2 = float(op["x2"]) * W, float(op["y2"]) * H
                head = max(sw * 3.5, 6.0)
                ang = math.atan2(y2 - y1, x2 - x1)
                # линию не доводим до острия, иначе торчит из-под треугольника
                bx, by = x2 - head * 0.9 * math.cos(ang), y2 - head * 0.9 * math.sin(ang)
                d.line([(x1, y1), (bx, by)], fill=color, width=sw, joint="curve")
                spread = math.radians(26)
                d.polygon(
                    [
                        (x2, y2),
                        (x2 - head * math.cos(ang - spread), y2 - head * math.sin(ang - spread)),
                        (x2 - head * math.cos(ang + spread), y2 - head * math.sin(ang + spread)),
                    ],
                    fill=color,
                )
            elif kind == "text":
                value = str(op.get("value") or "").strip()
                if not value:
                    continue
                size = max(10, int(round(float(op.get("size") or 0.05) * H)))
                font = _font(size)
                x, y = float(op["x"]) * W, float(op["y"]) * H
                # обводка, чтобы читалось на любом кадре
                d.multiline_text(
                    (x, y),
                    value,
                    font=font,
                    fill=color,
                    anchor="la",
                    spacing=size * 0.25,
                    stroke_width=max(2, size // 10),
                    stroke_fill=(0, 0, 0, 230),
                )
        except (KeyError, TypeError, ValueError):
            continue  # битую операцию молча пропускаем, остальное рисуем

    return layer.resize((max(1, width), max(1, height)), Image.LANCZOS)


def _draw_image(layer: Image.Image, op: dict, W: int, H: int, assets: Path):
    """Картинка из буфера: центр в (x,y), размер в долях кадра, поворот в градусах."""
    name = str(op.get("asset") or "")
    if not assets or not ASSET_RE.match(name):
        return
    path = Path(assets) / name
    if not path.exists():
        return
    im = Image.open(path).convert("RGBA")
    w = max(1, int(round(float(op.get("w") or 0.3) * W)))
    h = max(1, int(round(float(op.get("h") or 0.3) * H)))
    im = im.resize((w, h), Image.LANCZOS)
    rot = float(op.get("rot") or 0.0)
    if rot:
        # у canvas положительный угол крутит по часовой, у PIL — против
        im = im.rotate(-rot, expand=True, resample=Image.BICUBIC)
    cx = float(op.get("x") or 0.5) * W
    cy = float(op.get("y") or 0.5) * H
    layer.alpha_composite(im, (int(round(cx - im.width / 2)), int(round(cy - im.height / 2))))


def composite(frame_png: Path, ops: list, out: Path, max_width: int = 0,
              assets: Path = None) -> Path:
    """Кадр + слой аннотаций -> PNG (или JPEG, если так назван out)."""
    base = Image.open(frame_png).convert("RGBA")
    if max_width and base.width > max_width:
        h = max(1, round(base.height * max_width / base.width))
        base = base.resize((max_width, h), Image.LANCZOS)
    if ops:
        base = Image.alpha_composite(
            base, rasterize(ops, base.width, base.height, assets=assets)
        )
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.suffix.lower() in (".jpg", ".jpeg"):
        base.convert("RGB").save(out, quality=88, optimize=True)
    else:
        base.save(out)
    return out


def render_comment(
    source: str,
    comment: dict,
    out: Path,
    fps: float,
    max_width: int = 0,
    clean_cache: Path = None,
    assets: Path = None,
) -> Path:
    """Готовая картинка по комментарию. Если уже лежит свежая — не пересчитываем.

    Якорь — номер кадра, а не секунды: только он одинаково понимается
    браузером и ffmpeg (см. tc.time_of / tc.seek_time).
    """
    ops = comment.get("ops") or []
    frame = comment.get("frame")
    if frame is None:
        frame = frame_of(float(comment.get("t") or 0.0), fps)
    stamp = f"f{frame}-{ops_hash(ops)}-{max_width}"
    sidecar = out.with_suffix(out.suffix + ".id")
    if out.exists() and sidecar.exists() and sidecar.read_text().strip() == stamp:
        return out

    clean = (clean_cache or out.parent) / f"clean-f{frame}.png"
    if not clean.exists():
        media.extract_frame(source, seek_time(frame, fps), clean)
    composite(clean, ops, out, max_width=max_width, assets=assets)
    sidecar.write_text(stamp)
    return out
