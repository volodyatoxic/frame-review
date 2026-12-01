"""Чтение/запись ревью. Источник правды — review.json, всё остальное
(картинки, прокси, FEEDBACK.md) из него пересобирается.
"""

import os
import re
import signal
import threading
import unicodedata
from datetime import datetime
from pathlib import Path

from . import paths
from .media import MediaInfo
from .tc import fmt_tc, frame_of, snap

_LOCK = threading.RLock()
SCHEMA = 1


def now_iso() -> str:
    return datetime.now().astimezone().replace(microsecond=0).isoformat()


def slugify(name: str) -> str:
    base = Path(name).stem
    base = unicodedata.normalize("NFKD", base)
    base = re.sub(r"[^\w\-]+", "-", base, flags=re.UNICODE).strip("-")
    return (base or "video")[:48]


def make_id(source: str) -> str:
    return f"{datetime.now():%Y%m%d-%H%M%S}-{slugify(source)}"


def new_review(info: MediaInfo, title: str = "", parent: str = None) -> dict:
    rid = make_id(info.path)
    return {
        "schema": SCHEMA,
        "id": rid,
        "title": title or Path(info.path).name,
        "status": "open",
        "created_at": now_iso(),
        "submitted_at": None,
        "parent": parent,
        "source": info.to_dict(),
        "comments": [],
        "next_cid": 1,
    }


def save(review: dict) -> dict:
    with _LOCK:
        paths.write_json(paths.review_file(review["id"]), review)
        paths.LAST.parent.mkdir(parents=True, exist_ok=True)
        paths.LAST.write_text(review["id"], encoding="utf-8")
    return review


def load(rid: str) -> dict:
    data = paths.read_json(paths.review_file(rid))
    if not data:
        raise FileNotFoundError(f"ревью не найдено: {rid}")
    return data


def all_ids() -> list:
    if not paths.REVIEWS.exists():
        return []
    return sorted(
        (d.name for d in paths.REVIEWS.iterdir() if (d / "review.json").exists()),
        reverse=True,
    )


def resolve_id(ref: str = None) -> str:
    """'latest'/None -> последнее; иначе точное совпадение или уникальный префикс/подстрока."""
    ids = all_ids()
    if not ids:
        raise FileNotFoundError("ревью ещё не создавались")
    if not ref or ref in ("latest", "last", "-"):
        if paths.LAST.exists():
            cand = paths.LAST.read_text(encoding="utf-8").strip()
            if cand in ids:
                return cand
        return ids[0]
    if ref in ids:
        return ref
    hits = [i for i in ids if i.startswith(ref)] or [i for i in ids if ref in i]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise FileNotFoundError(f"ревью не найдено: {ref}")
    raise ValueError("под '%s' подходит несколько: %s" % (ref, ", ".join(hits[:6])))


def list_reviews() -> list:
    out = []
    for rid in all_ids():
        r = paths.read_json(paths.review_file(rid))
        if not r:
            continue
        rt = runtime(rid)
        out.append(
            {
                "id": rid,
                "title": r.get("title") or rid,
                "status": r.get("status") or "open",
                "created_at": r.get("created_at") or "",
                "comments": len(r.get("comments") or []),
                "source": (r.get("source") or {}).get("path") or "",
                "running": bool(rt),
                "url": (rt or {}).get("url") or "",
                "cache": paths.dir_size(paths.CACHE / rid) if (paths.CACHE / rid).exists() else 0,
            }
        )
    return out


# --------------------------------------------------------------------------- комментарии


def _stamp(review: dict, c: dict) -> dict:
    """Притянуть момент к середине его кадра и пересчитать тайм-коды.
    Делаем это здесь, а не только в браузере: комментарий может прилететь
    по API, и тогда t ровно на границе кадра увёл бы ffmpeg к соседнему."""
    src = review.get("source") or {}
    fps = float(src.get("fps") or 25)
    c["t"] = snap(float(c.get("t") or 0.0), fps)
    c["frame"] = frame_of(c["t"], fps)
    c["tc"] = fmt_tc(c["frame"], fps, int(src.get("start_frame") or 0))
    if c.get("t_out") is not None:
        c["t_out"] = snap(float(c["t_out"]), fps)
        c["frame_out"] = frame_of(float(c["t_out"]), fps)
        c["tc_out"] = fmt_tc(c["frame_out"], fps, int(src.get("start_frame") or 0))
    else:
        c.pop("frame_out", None)
        c.pop("tc_out", None)
    return c


def add_comment(review: dict, payload: dict) -> dict:
    with _LOCK:
        cid = f"c{review.get('next_cid', 1)}"
        review["next_cid"] = review.get("next_cid", 1) + 1
        c = {
            "id": cid,
            "t": max(0.0, float(payload.get("t") or 0.0)),
            "t_out": payload.get("t_out"),
            "text": (payload.get("text") or "").strip(),
            "ops": payload.get("ops") or [],
            "done": False,
            "created_at": now_iso(),
            "updated_at": now_iso(),
        }
        if c["t_out"] is not None:
            c["t_out"] = max(c["t"], float(c["t_out"]))
        review["comments"].append(_stamp(review, c))
        review["comments"].sort(key=lambda x: x["t"])
        save(review)
        return c


def update_comment(review: dict, cid: str, payload: dict) -> dict:
    with _LOCK:
        c = next((x for x in review["comments"] if x["id"] == cid), None)
        if c is None:
            raise KeyError(cid)
        for key in ("text", "ops", "done", "t", "t_out"):
            if key in payload:
                c[key] = payload[key]
        if c.get("text") is not None:
            c["text"] = str(c["text"]).strip()
        c["t"] = max(0.0, float(c.get("t") or 0.0))
        if c.get("t_out") is not None:
            c["t_out"] = max(c["t"], float(c["t_out"]))
        c["updated_at"] = now_iso()
        _stamp(review, c)
        review["comments"].sort(key=lambda x: x["t"])
        save(review)
        return c


def delete_comment(review: dict, cid: str) -> bool:
    with _LOCK:
        before = len(review["comments"])
        review["comments"] = [x for x in review["comments"] if x["id"] != cid]
        save(review)
        return len(review["comments"]) < before


def submit(review: dict) -> dict:
    with _LOCK:
        review["status"] = "submitted"
        review["submitted_at"] = now_iso()
        save(review)
        return review


def reopen(review: dict) -> dict:
    with _LOCK:
        review["status"] = "open"
        review["submitted_at"] = None
        save(review)
        return review


# --------------------------------------------------------------------------- runtime


def write_runtime(rid: str, port: int, token: str, url: str, pid: int = None,
                  urls: dict = None, tunnel_pid: int = None) -> None:
    paths.write_json(
        paths.runtime_file(rid),
        {
            "pid": pid or os.getpid(),
            "port": port,
            "token": token,
            "url": url,
            "urls": urls or {"local": url},
            "tunnel_pid": tunnel_pid,
            "at": now_iso(),
        },
    )


def runtime(rid: str) -> dict:
    """runtime.json, но только если процесс действительно жив."""
    rt = paths.read_json(paths.runtime_file(rid))
    if not rt:
        return {}
    pid = rt.get("pid")
    if not pid:
        return {}
    try:
        os.kill(int(pid), 0)
    except (OSError, ValueError):
        return {}
    return rt


def clear_runtime(rid: str) -> None:
    try:
        paths.runtime_file(rid).unlink()
    except OSError:
        pass


def stop(rid: str) -> bool:
    rt = runtime(rid)
    if not rt:
        clear_runtime(rid)
        return False
    # по-хорошему: сервис поднимет флаг, вкладка в браузере закроется сама
    from .server import request_shutdown, wait_gone
    if request_shutdown(rt):
        wait_gone(rt.get("pid"))
    for key in ("tunnel_pid", "pid"):   # туннель гасим тоже, иначе повиснет
        if rt.get(key):
            try:
                os.kill(int(rt[key]), signal.SIGTERM)
            except OSError:
                pass
    clear_runtime(rid)
    return True
