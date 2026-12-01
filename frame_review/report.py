"""Сборка того, что получает агент: папка-бандл с FEEDBACK.md и картинками.

Бандл целиком лежит в кэше и в любой момент пересобирается из review.json,
поэтому его не жалко подметать по TTL.
"""

from pathlib import Path

from . import paths, render
from .tc import fmt_dur


def plural(n: int, one: str, few: str, many: str) -> str:
    d, h = n % 10, n % 100
    if d == 1 and h != 11:
        return one
    if 2 <= d <= 4 and not (10 <= h < 20):
        return few
    return many


def bundle(review: dict, max_width: int = 0, quiet: bool = True) -> Path:
    """Отрендерить все кадры и написать FEEDBACK.md. Возвращает папку бандла."""
    rid = review["id"]
    src = (review.get("source") or {}).get("path") or ""
    out_dir = paths.cache_dir(rid)
    frames = paths.frames_dir(rid)
    comments = review.get("comments") or []

    fps = float((review.get("source") or {}).get("fps") or 25)
    rendered, failed = [], []
    for c in comments:
        if not Path(src).exists():
            failed.append((c, "исходный файл не найден"))
            continue
        try:
            png = render.render_comment(
                src, c, frames / f"{c['id']}.png", fps,
                max_width=max_width, clean_cache=frames,
                assets=paths.assets_dir(rid),
            )
            rendered.append((c, png))
        except Exception as exc:  # кадр не достался — остальное всё равно отдаём
            failed.append((c, str(exc)))

    md = _markdown(review, rendered, failed, out_dir)
    (out_dir / "FEEDBACK.md").write_text(md, encoding="utf-8")
    paths.touch(rid)
    return out_dir


def _markdown(review: dict, rendered: list, failed: list, out_dir: Path) -> str:
    src = review.get("source") or {}
    comments = review.get("comments") or []
    pngs = {c["id"]: p for c, p in rendered}
    errs = {c["id"]: e for c, e in failed}

    lines = []
    lines.append(f"# Правки: {review.get('title') or review['id']}")
    lines.append("")
    meta = [
        f"{src.get('width')}×{src.get('height')}",
        f"{src.get('fps', 0):.4g} fps",
        fmt_dur(src.get("duration") or 0),
        f"{len(comments)} комм.",
        "отправлено" if review.get("status") == "submitted" else "ещё правится",
    ]
    lines.append(" · ".join(str(m) for m in meta))
    lines.append("")
    lines.append(f"- Исходник: `{src.get('path')}`")
    lines.append(f"- Ревью: `{review['id']}`")
    if review.get("parent"):
        lines.append(f"- Предыдущая версия: `{review['parent']}`")
    lines.append("")

    if not comments:
        lines.append("Комментариев нет.")
        lines.append("")
        return "\n".join(lines)

    lines.append(
        "Картинки ниже — кадр из оригинала в полном разрешении с рисунком "
        "поверх. Пути относительные, файлы рядом с этим `FEEDBACK.md`."
    )
    lines.append("")
    lines.append("---")
    lines.append("")

    for i, c in enumerate(comments, 1):
        head = f"## {i}. {c.get('tc')}"
        if c.get("tc_out"):
            head += f" → {c['tc_out']}  (диапазон)"
        lines.append(head)
        detail = f"`{c.get('t', 0):.3f}` c · кадр `{c.get('frame')}`"
        if c.get("done"):
            detail += " · помечено как решённое"
        lines.append(detail)
        lines.append("")
        text = (c.get("text") or "").strip()
        lines.append(text if text else "_(без текста, только рисунок)_")
        lines.append("")
        if c["id"] in pngs:
            rel = Path(pngs[c["id"]]).relative_to(out_dir)
            lines.append(f"![{c.get('tc')}]({rel})")
            lines.append("")
        elif c["id"] in errs:
            lines.append(f"> кадр отрендерить не удалось: {errs[c['id']]}")
            lines.append("")

    ops_total = sum(len(c.get("ops") or []) for c in comments)
    n = len(comments)
    lines.append("---")
    lines.append("")
    lines.append(
        f"Итого {n} {plural(n, 'комментарий', 'комментария', 'комментариев')}, "
        f"{ops_total} {plural(ops_total, 'пометка', 'пометки', 'пометок')} на кадрах."
    )
    lines.append("")
    return "\n".join(lines)
