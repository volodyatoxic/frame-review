"""Второй режим: редактор коллажных вырезок из фотографий.

    review cut a.png b.jpg --out ~/scene/cut --wait

Агент кладёт в сессию фотографии, владелец режет их в браузере на слои
(лассо, полигон, умное выделение Apple Vision, кисть с подложкой), по кнопке
«Отправить агенту» каждый слой уходит отдельным PNG.

Где что лежит:
    ~/.frame-review/cuts/<id>/cut.json            имена, порядок, видимость слоёв
    ~/.frame-review/cuts/<id>/layers/<n>/<lid>.png пиксели слоёв — ручная работа,
                                                   пересобрать не из чего, живут вечно
    ~/Library/Caches/frame-review/<id>/src/<n>.png исходник, развёрнутый по EXIF —
                                                   производное, подметается
    <--out> или ~/Library/Caches/frame-review/<id>/export/   результат для агента

Экспорт собирается из слоёв на диске, поэтому `review cut-get` может
пересобрать его в любой момент, даже когда браузер уже закрыт.
"""

import hashlib
import io
import json
import re
import shutil
import subprocess
import threading
import unicodedata
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image, ImageOps

from . import paths, server

SCHEMA = 1
CUTS = paths.STORE / "cuts"
LAST = paths.STORE / "last-cut"
MAX_LAYER = 400 * 1024 * 1024
IMG_EXT = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".heic", ".bmp", ".gif"}
_LOCK = threading.RLock()
VISION_SRC = Path(__file__).parent / "visionmask.swift"
LID_RE = re.compile(r"^L\d{1,6}$")


# --------------------------------------------------------------------- хранилище


def now_iso() -> str:
    return datetime.now().astimezone().replace(microsecond=0).isoformat()


def cut_dir(cid: str) -> Path:
    return CUTS / cid


def cut_file(cid: str) -> Path:
    return CUTS / cid / "cut.json"


def runtime_file(cid: str) -> Path:
    return CUTS / cid / "runtime.json"


def layers_dir(cid: str, n: int) -> Path:
    d = CUTS / cid / "layers" / str(n)
    d.mkdir(parents=True, exist_ok=True)
    return d


def slug(name: str, fallback: str = "layer") -> str:
    base = unicodedata.normalize("NFC", str(name))
    base = re.sub(r"[^\w\-]+", "_", base, flags=re.UNICODE).strip("_")
    return (base or fallback)[:48]


def new_cut(files: list, title: str = "", out: str = "") -> dict:
    images = []
    for i, f in enumerate(files):
        p = Path(f).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"нет такого файла: {f}")
        if p.suffix.lower() not in IMG_EXT:
            raise ValueError(f"не похоже на картинку: {p.name}")
        try:
            with Image.open(p) as im:
                im = ImageOps.exif_transpose(im)
                w, h = im.size
        except Exception as exc:
            raise ValueError(f"не открыть {p.name}: {exc}") from exc
        images.append({
            "n": i,
            "name": p.name,
            "path": str(p),
            "w": w,
            "h": h,
            # снизу вверх; L0 — сам исходник, пока его не тронули, пикселей на диске нет
            "layers": [{"id": "L0", "name": "исходник", "visible": True, "base": True}],
            "next_lid": 1,
        })
    if not images:
        raise ValueError("дай хотя бы одну картинку")
    first = Path(images[0]["path"]).stem
    cid = f"cut-{datetime.now():%Y%m%d-%H%M%S}-{slug(first, 'img')[:32]}"
    return {
        "schema": SCHEMA,
        "kind": "cut",
        "id": cid,
        "title": title or (images[0]["name"] + (f" +{len(images) - 1}" if len(images) > 1 else "")),
        "status": "open",
        "created_at": now_iso(),
        "submitted_at": None,
        "out": str(Path(out).expanduser().resolve()) if out else "",
        "images": images,
    }


def save(cut: dict) -> dict:
    with _LOCK:
        paths.write_json(cut_file(cut["id"]), cut)
        LAST.parent.mkdir(parents=True, exist_ok=True)
        LAST.write_text(cut["id"], encoding="utf-8")
    return cut


def load(cid: str) -> dict:
    data = paths.read_json(cut_file(cid))
    if not data:
        raise FileNotFoundError(f"сессия вырезок не найдена: {cid}")
    return data


def all_ids() -> list:
    if not CUTS.exists():
        return []
    return sorted((d.name for d in CUTS.iterdir() if (d / "cut.json").exists()), reverse=True)


def resolve_id(ref: str = None) -> str:
    ids = all_ids()
    if not ids:
        raise FileNotFoundError("сессий вырезок ещё не было")
    if not ref or ref in ("latest", "last", "-"):
        if LAST.exists():
            cand = LAST.read_text(encoding="utf-8").strip()
            if cand in ids:
                return cand
        return ids[0]
    if ref in ids:
        return ref
    hits = [i for i in ids if i.startswith(ref)] or [i for i in ids if ref in i]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise FileNotFoundError(f"сессия вырезок не найдена: {ref}")
    raise ValueError("под '%s' подходит несколько: %s" % (ref, ", ".join(hits[:6])))


def write_runtime(cid: str, port: int, token: str, url: str, urls: dict = None,
                  tunnel_pid: int = None) -> None:
    import os
    paths.write_json(runtime_file(cid), {
        "pid": os.getpid(), "port": port, "token": token, "url": url,
        "urls": urls or {"local": url}, "tunnel_pid": tunnel_pid, "at": now_iso(),
    })


def runtime(cid: str) -> dict:
    import os
    rt = paths.read_json(runtime_file(cid))
    if not rt or not rt.get("pid"):
        return {}
    try:
        os.kill(int(rt["pid"]), 0)
    except (OSError, ValueError):
        return {}
    return rt


def clear_runtime(cid: str) -> None:
    try:
        runtime_file(cid).unlink()
    except OSError:
        pass


def stop(cid: str) -> bool:
    import os
    import signal
    rt = runtime(cid)
    clear_runtime(cid)
    if not rt:
        return False
    if server.request_shutdown(rt):      # вкладка закроется сама
        server.wait_gone(rt.get("pid"))
    for key in ("tunnel_pid", "pid"):
        if rt.get(key):
            try:
                os.kill(int(rt[key]), signal.SIGTERM)
            except OSError:
                pass
    return True


def list_cuts() -> list:
    out = []
    for cid in all_ids():
        c = paths.read_json(cut_file(cid))
        if not c:
            continue
        rt = runtime(cid)
        out.append({
            "id": cid,
            "title": c.get("title") or cid,
            "status": c.get("status") or "open",
            "images": len(c.get("images") or []),
            "layers": sum(len(i.get("layers") or []) for i in c.get("images") or []),
            "running": bool(rt),
            "url": (rt or {}).get("url") or "",
            "out": export_dir(c),
        })
    return out


# --------------------------------------------------------------------- исходник


def source_png(cut: dict, n: int) -> Path:
    """Исходник, развёрнутый по EXIF, в PNG: браузер, Vision и экспорт видят
    одни и те же пиксели в одних и тех же координатах. Производное — в кэш."""
    img = cut["images"][n]
    src = Path(img["path"])
    out = paths.cache_dir(cut["id"]) / "src" / f"{n}.png"
    if out.exists() and src.exists() and out.stat().st_mtime >= src.stat().st_mtime:
        return out
    if not src.exists():
        if out.exists():
            return out
        raise FileNotFoundError(f"исходник пропал: {src}")
    out.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(src) as im:
        im = ImageOps.exif_transpose(im)
        im = im.convert("RGBA") if im.mode in ("RGBA", "LA", "P", "PA") else im.convert("RGB")
        tmp = out.with_suffix(".tmp.png")
        im.save(tmp, "PNG", compress_level=1)
        tmp.replace(out)
    return out


def layer_image(cut: dict, n: int, layer: dict) -> Image.Image:
    """Пиксели слоя на полном холсте исходника (RGBA)."""
    img = cut["images"][n]
    f = layers_dir(cut["id"], n) / f"{layer['id']}.png"
    if f.exists():
        im = Image.open(f).convert("RGBA")
    elif layer.get("base"):
        im = Image.open(source_png(cut, n)).convert("RGBA")
    else:
        im = Image.new("RGBA", (img["w"], img["h"]), (0, 0, 0, 0))
    if im.size != (img["w"], img["h"]):
        canvas = Image.new("RGBA", (img["w"], img["h"]), (0, 0, 0, 0))
        canvas.paste(im, (0, 0))
        im = canvas
    return im


# --------------------------------------------------------------------- умное выделение


def vision_bin() -> Path:
    """Собираем swift-хелпер один раз и кладём в кэш по хэшу исходника."""
    digest = hashlib.sha1(VISION_SRC.read_bytes()).hexdigest()[:10]
    exe = paths.CACHE / "_bin" / f"visionmask-{digest}"
    if exe.exists():
        return exe
    swiftc = shutil.which("swiftc")
    if not swiftc:
        raise RuntimeError("нет swiftc (Xcode Command Line Tools) — умное выделение недоступно, "
                           "есть волшебная палочка")
    exe.parent.mkdir(parents=True, exist_ok=True)
    tmp = exe.with_suffix(".tmp")
    cp = subprocess.run([swiftc, "-O", str(VISION_SRC), "-o", str(tmp)],
                        capture_output=True, text=True, timeout=300)
    if cp.returncode != 0:
        raise RuntimeError("не собрался visionmask: " + (cp.stderr or cp.stdout)[-400:])
    tmp.replace(exe)
    return exe


def smart_mask(cut: dict, n: int, mode: str = "foreground", rect=None, point=None):
    """(png-байты маски, x, y) или исключение с человеческим текстом."""
    exe = vision_bin()
    src = source_png(cut, n)
    out = paths.cache_dir(cut["id"]) / "smart" / f"{n}-{datetime.now():%H%M%S%f}.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    args = [str(exe), str(src), str(out), "person" if mode == "person" else "foreground"]
    r = [int(round(v)) for v in (rect or [0, 0, 0, 0])]
    args += [str(v) for v in r]
    if point:
        args += [str(int(round(point[0]))), str(int(round(point[1])))]
    cp = subprocess.run(args, capture_output=True, text=True, timeout=120)
    try:
        info = json.loads((cp.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        info = {}
    if cp.returncode == 3:
        raise LookupError(info.get("error") or "объектов не найдено")
    if cp.returncode != 0 or not out.exists():
        raise RuntimeError(info.get("error") or (cp.stderr or "Vision не ответил")[-300:])
    data = out.read_bytes()
    out.unlink(missing_ok=True)
    return data, int(info.get("x") or 0), int(info.get("y") or 0)


# --------------------------------------------------------------------- экспорт


def export_dir(cut: dict) -> str:
    return cut.get("out") or str(paths.CACHE / cut["id"] / "export")


def export(cut: dict) -> Path:
    """Каждый слой — PNG на полном холсте исходника (координаты общие, части
    собираются обратно наложением) + обрезанный по альфе + layers.json."""
    root = Path(export_dir(cut))
    root.mkdir(parents=True, exist_ok=True)
    manifest = {"id": cut["id"], "title": cut.get("title"), "exported_at": now_iso(),
                "order": "снизу вверх: z=0 — самый нижний слой", "images": []}
    used = set()
    for img in cut["images"]:
        n = img["n"]
        stem = slug(Path(img["name"]).stem, f"img{n}")
        if stem in used:
            stem = f"{stem}_{n}"
        used.add(stem)
        d = root / stem
        d.mkdir(parents=True, exist_ok=True)

        # подчищаем только то, что сами писали в прошлый раз
        prev = paths.read_json(d / "layers.json") or {}
        for L in prev.get("layers") or []:
            for key in ("file", "crop_file"):
                if L.get(key):
                    (d / L[key]).unlink(missing_ok=True)
        (d / "full").mkdir(exist_ok=True)
        (d / "crop").mkdir(exist_ok=True)

        composite = Image.new("RGBA", (img["w"], img["h"]), (0, 0, 0, 0))
        rows = []
        for z, layer in enumerate(img["layers"]):
            im = layer_image(cut, n, layer)
            bbox = im.getchannel("A").getbbox()
            name = f"{z:02d}_{slug(layer.get('name') or layer['id'])}.png"
            row = {
                "z": z,
                "id": layer["id"],
                "name": layer.get("name") or layer["id"],
                "visible": bool(layer.get("visible", True)),
                "base": bool(layer.get("base")),
                "file": f"full/{name}",
                "crop_file": None,
                "bbox": None,
            }
            im.save(d / row["file"], "PNG", compress_level=6)
            if bbox:
                x0, y0, x1, y1 = bbox
                row["bbox"] = {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}
                row["crop_file"] = f"crop/{name}"
                im.crop(bbox).save(d / row["crop_file"], "PNG", compress_level=6)
                if row["visible"]:
                    composite.alpha_composite(im)
            rows.append(row)
        composite.save(d / "composite.png", "PNG", compress_level=6)
        meta = {
            "source": img["path"],
            "name": img["name"],
            "width": img["w"],
            "height": img["h"],
            "composite": "composite.png",
            "order": "снизу вверх: z=0 — самый нижний слой",
            "layers": rows,
        }
        paths.write_json(d / "layers.json", meta)
        manifest["images"].append({"name": img["name"], "dir": stem,
                                   "layers": len(rows)})
    paths.write_json(root / "cut.json", manifest)
    return root


def summary(cut: dict, root: Path) -> str:
    """Текст для агента: что где лежит."""
    lines = [f"# Вырезки: {cut.get('title')}", "", f"Папка: {root}", ""]
    for entry in (paths.read_json(root / "cut.json") or {}).get("images") or []:
        d = root / entry["dir"]
        meta = paths.read_json(d / "layers.json") or {}
        lines.append(f"## {meta.get('name')}  ({meta.get('width')}×{meta.get('height')})")
        lines.append(f"{d}/layers.json · composite.png")
        for L in reversed(meta.get("layers") or []):
            b = L.get("bbox")
            box = f"bbox {b['x']},{b['y']} {b['w']}×{b['h']}" if b else "пустой"
            vis = "" if L["visible"] else " · скрыт"
            lines.append(f"- z{L['z']} «{L['name']}» — {box}{vis} · {L['file']}"
                         + (f" · {L['crop_file']}" if L.get("crop_file") else ""))
        lines.append("")
    return "\n".join(lines)


# --------------------------------------------------------------------- веб


class CutState:
    def __init__(self, cut: dict, token: str):
        self.cut = cut
        self.token = token
        self.submitted = threading.Event()
        self.lock = threading.RLock()
        self.export_root = None
        self.closing = False


class CutHandler(server.Handler):
    state: CutState = None

    def do_GET(self):
        route = urlparse(self.path).path
        st = self.state
        if route == "/":
            return self._send(302, b"", "text/plain",
                              {"Location": f"/c/{st.cut['id']}?t={st.token}"})
        if route.startswith("/static/"):
            name = route[len("/static/"):]
            if "/" in name or ".." in name:
                return self._send(403, b"nope")
            return self._file(server.WEB / name)
        if not self._authed():
            return self._send(403, "Нужен токен из ссылки, которую напечатал review cut.\n"
                              .encode("utf-8"))
        if route.startswith("/c/"):
            return self._file(server.WEB / "cut.html")
        if route == "/api/ping":
            return self._json({"closing": st.closing})
        if route == "/api/state":
            with st.lock:
                data = json.loads(json.dumps(st.cut))
            for img in data["images"]:
                d = layers_dir(st.cut["id"], img["n"])
                img["saved"] = sorted(f.stem for f in d.glob("L*.png"))
            return self._json({"cut": data, "export": export_dir(st.cut)})
        m = re.match(r"^/img/(\d+)$", route)
        if m:
            n = int(m.group(1))
            if n >= len(st.cut["images"]):
                return self._send(404, b"no image")
            try:
                return self._file(source_png(st.cut, n), "image/png")
            except Exception as exc:
                return self._send(500, str(exc).encode("utf-8"))
        m = re.match(r"^/api/layer/(\d+)/(L\d+)\.png$", route)
        if m:
            f = layers_dir(st.cut["id"], int(m.group(1))) / f"{m.group(2)}.png"
            return self._file(f, "image/png")
        return self._send(404, b"not found")

    def do_PUT(self):
        route = urlparse(self.path).path
        if not self._authed():
            return self._send(403, b"forbidden")
        m = re.match(r"^/api/layer/(\d+)/(L\d+)$", route)
        if not m:
            return self._send(404, b"not found")
        st = self.state
        n, lid = int(m.group(1)), m.group(2)
        if n >= len(st.cut["images"]):
            return self._send(404, b"no image")
        size = int(self.headers.get("Content-Length") or 0)
        if size <= 0 or size > MAX_LAYER:
            return self._json({"error": "пусто или слишком большой слой"}, 413)
        data = self.rfile.read(size)
        try:
            im = Image.open(io.BytesIO(data))
            im.load()
        except Exception:
            return self._json({"error": "это не PNG"}, 415)
        img = st.cut["images"][n]
        if im.size != (img["w"], img["h"]):
            return self._json({"error": f"слой {im.size} не совпал с холстом"}, 422)
        # перекодируем: на диск попадает ровно RGBA-картинка, ничего постороннего
        f = layers_dir(st.cut["id"], n) / f"{lid}.png"
        tmp = f.with_suffix(".tmp.png")
        im.convert("RGBA").save(tmp, "PNG", compress_level=1)
        tmp.replace(f)
        return self._json({"ok": True})

    def do_POST(self):
        route = urlparse(self.path).path
        if not self._authed():
            return self._send(403, b"forbidden")
        st = self.state

        if route == "/api/shutdown":
            return self._shutdown()

        if route == "/api/meta":
            body = self._body()
            try:
                n = int(body.get("n"))
                img = st.cut["images"][n]
            except (TypeError, ValueError, IndexError):
                return self._json({"error": "нет такой картинки"}, 404)
            layers = []
            for L in body.get("layers") or []:
                lid = str(L.get("id") or "")
                if not LID_RE.match(lid):
                    continue
                layers.append({"id": lid, "name": str(L.get("name") or lid)[:80],
                               "visible": bool(L.get("visible", True)),
                               **({"base": True} if L.get("base") else {})})
            keep = {L["id"] for L in layers}
            with st.lock:
                img["layers"] = layers
                img["next_lid"] = max(int(body.get("next_lid") or 0), img.get("next_lid", 1))
                save(st.cut)
            # удалённые слои: файл уносим в корзину сессии, а не стираем
            d = layers_dir(st.cut["id"], n)
            for f in d.glob("L*.png"):
                if f.stem not in keep:
                    trash = d / "_deleted"
                    trash.mkdir(exist_ok=True)
                    f.replace(trash / f.name)
            return self._json({"ok": True})

        if route == "/api/smart":
            body = self._body()
            try:
                n = int(body.get("n"))
                st.cut["images"][n]
            except (TypeError, ValueError, IndexError):
                return self._json({"error": "нет такой картинки"}, 404)
            try:
                data, x, y = smart_mask(st.cut, n, body.get("mode") or "foreground",
                                        body.get("rect"), body.get("point"))
            except LookupError as exc:
                return self._json({"error": str(exc), "empty": True}, 404)
            except Exception as exc:
                return self._json({"error": str(exc)}, 500)
            return self._send(200, data, "image/png",
                              {"X-Mask-X": str(x), "X-Mask-Y": str(y)})

        if route == "/api/submit":
            with st.lock:
                st.cut["status"] = "submitted"
                st.cut["submitted_at"] = now_iso()
                save(st.cut)
                try:
                    root = export(st.cut)
                except Exception as exc:
                    return self._json({"error": f"экспорт: {exc}"}, 500)
                st.export_root = root
            st.submitted.set()
            return self._json({"ok": True, "export": str(root)})

        if route == "/api/reopen":
            with st.lock:
                st.cut["status"] = "open"
                st.cut["submitted_at"] = None
                save(st.cut)
            st.submitted.clear()
            return self._json({"ok": True})

        return self._send(404, b"not found")

    def do_PATCH(self):
        return self._send(404, b"not found")

    def do_DELETE(self):
        return self._send(404, b"not found")


def serve(cut: dict, port: int = 0, token: str = "", host: str = "127.0.0.1") -> tuple:
    import secrets
    token = token or secrets.token_urlsafe(12)
    port = port or server.free_port()
    state = CutState(cut, token)
    handler = type("BoundCutHandler", (CutHandler,), {"state": state})
    httpd = server.QuietServer((host, port), handler)
    threading.Thread(target=httpd.serve_forever, name="http", daemon=True).start()
    # Vision собираем заранее, пока человек разглядывает картинку
    threading.Thread(target=lambda: _try(vision_bin), name="vision", daemon=True).start()
    return httpd, state, f"/c/{cut['id']}?t={token}"


def _try(fn):
    try:
        fn()
    except Exception:
        pass
