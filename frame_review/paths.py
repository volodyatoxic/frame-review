"""Где что лежит.

Постоянно (килобайты, живёт вечно):
    ~/.frame-review/reviews/<id>/review.json   — текст правок и вектор аннотаций
    ~/.frame-review/reviews/<id>/runtime.json  — pid/порт/токен работающего сервера
    ~/.frame-review/last                       — id последнего ревью

Производное (десятки/сотни мегабайт, подметается):
    ~/Library/Caches/frame-review/<id>/proxy.mp4
    ~/Library/Caches/frame-review/<id>/frames/*.png
    ~/Library/Caches/frame-review/<id>/thumbs/*.jpg
    ~/Library/Caches/frame-review/<id>/FEEDBACK.md

~/Library/Caches — системный кэш macOS: его выметает сама система под
давлением на диск и не кладёт в Time Machine. Плюс свой TTL (см. sweep).
"""

import json
import os
import shutil
import time
from pathlib import Path

STORE = Path(os.environ.get("FRAME_REVIEW_STORE", Path.home() / ".frame-review"))
CACHE = Path(
    os.environ.get("FRAME_REVIEW_CACHE", Path.home() / "Library/Caches/frame-review")
)
REVIEWS = STORE / "reviews"
LAST = STORE / "last"
TTL_DAYS = int(os.environ.get("FRAME_REVIEW_TTL_DAYS", "7"))


def review_dir(rid: str) -> Path:
    return REVIEWS / rid


def review_file(rid: str) -> Path:
    return REVIEWS / rid / "review.json"


def runtime_file(rid: str) -> Path:
    return REVIEWS / rid / "runtime.json"


def assets_dir(rid: str) -> Path:
    """Картинки, вставленные из буфера. Это ИСХОДНЫЕ данные, а не производное:
    пересобрать их не из чего, поэтому живут рядом с review.json и не метутся."""
    d = REVIEWS / rid / "assets"
    d.mkdir(parents=True, exist_ok=True)
    return d


def cache_dir(rid: str) -> Path:
    d = CACHE / rid
    d.mkdir(parents=True, exist_ok=True)
    return d


def frames_dir(rid: str) -> Path:
    d = cache_dir(rid) / "frames"
    d.mkdir(parents=True, exist_ok=True)
    return d


def thumbs_dir(rid: str) -> Path:
    d = cache_dir(rid) / "thumbs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def write_json(path: Path, data) -> None:
    """Атомарно: сначала в .tmp, потом replace — чтобы не остаться с битым json."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def read_json(path: Path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def touch(rid: str) -> None:
    """Отметить кэш использованным — чтобы TTL не съел активное ревью."""
    d = CACHE / rid
    if d.exists():
        os.utime(d, None)


def sweep(days: int = None, keep: set = ()) -> list:
    """Снести кэш-папки, которых не касались N дней. Возвращает список снесённых."""
    days = TTL_DAYS if days is None else days
    if not CACHE.exists():
        return []
    cutoff = time.time() - days * 86400
    gone = []
    for d in sorted(CACHE.iterdir()):
        if not d.is_dir() or d.name in keep:
            continue
        newest = d.stat().st_mtime
        for p in d.rglob("*"):
            try:
                newest = max(newest, p.stat().st_mtime)
            except OSError:
                pass
        if newest < cutoff:
            shutil.rmtree(d, ignore_errors=True)
            gone.append(d.name)
    return gone


def dir_size(path: Path) -> int:
    total = 0
    for p in Path(path).rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            pass
    return total


def human_size(n: int) -> str:
    for unit in ("Б", "КБ", "МБ", "ГБ"):
        if n < 1024 or unit == "ГБ":
            return f"{n:.0f} {unit}" if unit == "Б" else f"{n:.1f} {unit}"
        n /= 1024.0
    return f"{n:.1f} ГБ"
