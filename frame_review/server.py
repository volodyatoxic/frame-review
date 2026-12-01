"""Локальный веб-сервис ревью.

Только 127.0.0.1 + случайный токен в URL, чтобы другой процесс на машине
не читал твои правки. stdlib http.server: кроме Pillow зависимостей нет.
"""

import hashlib
import io
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from PIL import Image

from . import media, paths, render, report, store, tc

WEB = Path(__file__).parent / "web"
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
}
CHUNK = 256 * 1024
SHUTDOWN_GRACE = 1.6     # вкладка пингует раз в секунду — успеет увидеть closing
MAX_ASSET = 20 * 1024 * 1024


class State:
    def __init__(self, review: dict, info: media.MediaInfo, pb: media.Playback, token: str):
        self.review = review
        self.info = info
        self.pb = pb
        self.token = token
        self.submitted = threading.Event()
        self.lock = threading.RLock()
        self.rev = 0
        self.closing = False       # вкладка увидит в /api/ping и закроется сама

    def bump(self):
        self.rev += 1

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "review": self.review,
                "playback": self.pb.to_dict(),
                "rev": self.rev,
                "bundle": str(paths.CACHE / self.review["id"]),
            }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    state: State = None
    server_version = "frame-review"
    sys_version = ""

    # ------------------------------------------------------------- служебное

    def log_message(self, fmt, *args):
        if os.environ.get("FRAME_REVIEW_DEBUG"):
            super().log_message(fmt, *args)

    def _query(self) -> dict:
        return parse_qs(urlparse(self.path).query)

    def _authed(self) -> bool:
        q = self._query()
        token = (q.get("t") or [""])[0] or self.headers.get("X-Review-Token") or ""
        return secrets.compare_digest(str(token), self.state.token)

    def _send(self, status: int, body: bytes = b"", ctype: str = "text/plain; charset=utf-8",
              extra: dict = None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD" and body:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _json(self, data, status: int = 200):
        self._send(status, json.dumps(data, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _body(self) -> dict:
        try:
            n = int(self.headers.get("Content-Length") or 0)
            return json.loads(self.rfile.read(n) or b"{}") if n else {}
        except (ValueError, OSError):
            return {}

    def _file(self, path: Path, ctype: str = None, ranged: bool = False):
        path = Path(path)
        if not path.exists():
            return self._send(404, b"not found")
        ctype = ctype or MIME.get(path.suffix.lower(), "application/octet-stream")
        size = path.stat().st_size
        start, end, status = 0, size - 1, 200

        rng = self.headers.get("Range") if ranged else None
        if rng and rng.startswith("bytes="):
            spec = rng[6:].split(",")[0].strip()
            first, _, last = spec.partition("-")
            try:
                if first == "":
                    start, end = max(0, size - int(last)), size - 1
                else:
                    start = int(first)
                    end = int(last) if last else size - 1
            except ValueError:
                start, end = 0, size - 1
            if start >= size or start > end:
                return self._send(416, b"", "text/plain",
                                  {"Content-Range": f"bytes */{size}"})
            end = min(end, size - 1)
            status = 206

        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Last-Modified", formatdate(path.stat().st_mtime, usegmt=True))
        if ranged:
            self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        if not ranged:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command == "HEAD":
            return
        with path.open("rb") as fh:
            fh.seek(start)
            left = length
            while left > 0:
                buf = fh.read(min(CHUNK, left))
                if not buf:
                    break
                try:
                    self.wfile.write(buf)
                except (BrokenPipeError, ConnectionResetError):
                    return
                left -= len(buf)

    # ------------------------------------------------------------- маршруты

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        route = urlparse(self.path).path
        st = self.state

        if route == "/":
            url = f"/r/{st.review['id']}?t={st.token}"
            return self._send(302, b"", "text/plain", {"Location": url})

        if route.startswith("/static/"):
            name = route[len("/static/"):]
            if "/" in name or ".." in name:
                return self._send(403, b"nope")
            return self._file(WEB / name)

        if not self._authed():
            return self._send(403, "Нужен токен из ссылки, которую напечатал review open.\n"
                              .encode("utf-8"))

        if route.startswith("/r/"):
            return self._file(WEB / "index.html")

        if route == "/api/state":
            return self._json(st.snapshot())

        if route == "/api/ping":
            return self._json({"closing": bool(getattr(st, "closing", False))})

        if route == "/media/video":
            pb = st.pb.to_dict()
            if pb["state"] != "ready" or not pb["file"]:
                return self._json({"error": "playback", "playback": pb}, 503)
            return self._file(Path(pb["file"]), ranged=True)

        if route.startswith("/api/asset/"):
            name = route[len("/api/asset/"):]
            if not render.ASSET_RE.match(name):
                return self._send(403, b"bad asset name")
            return self._file(paths.assets_dir(st.review["id"]) / name)

        if route.startswith("/api/thumb/"):
            cid = route[len("/api/thumb/"):].removesuffix(".jpg")
            return self._thumb(cid)

        if route == "/api/frame":
            try:
                t = float((self._query().get("t") or ["0"])[0])
            except ValueError:
                t = 0.0
            return self._clean_frame(t)

        return self._send(404, b"not found")

    def do_POST(self):
        route = urlparse(self.path).path
        if not self._authed():
            return self._send(403, b"forbidden")
        st = self.state

        if route == "/api/shutdown":
            return self._shutdown()

        if route == "/api/assets":
            return self._upload_asset()

        if route == "/api/comments":
            payload = self._body()
            with st.lock:
                c = store.add_comment(st.review, payload)
                st.bump()
            return self._json({"ok": True, "comment": c})

        if route == "/api/submit":
            with st.lock:
                store.submit(st.review)
                st.bump()
            threading.Thread(
                target=lambda: report.bundle(st.review), name="bundle", daemon=True
            ).start()
            st.submitted.set()
            return self._json({"ok": True, "bundle": str(paths.CACHE / st.review["id"])})

        if route == "/api/reopen":
            with st.lock:
                store.reopen(st.review)
                st.bump()
            st.submitted.clear()
            return self._json({"ok": True})

        return self._send(404, b"not found")

    def do_PATCH(self):
        route = urlparse(self.path).path
        if not self._authed():
            return self._send(403, b"forbidden")
        if route.startswith("/api/comments/"):
            cid = route[len("/api/comments/"):]
            try:
                with self.state.lock:
                    c = store.update_comment(self.state.review, cid, self._body())
                    self.state.bump()
            except KeyError:
                return self._send(404, b"no such comment")
            return self._json({"ok": True, "comment": c})
        return self._send(404, b"not found")

    def do_DELETE(self):
        route = urlparse(self.path).path
        if not self._authed():
            return self._send(403, b"forbidden")
        if route.startswith("/api/comments/"):
            cid = route[len("/api/comments/"):]
            with self.state.lock:
                ok = store.delete_comment(self.state.review, cid)
                self.state.bump()
            return self._json({"ok": ok})
        return self._send(404, b"not found")

    def _shutdown(self):
        """Агент забрал правки и гасит сервис: сначала поднимаем флаг, чтобы
        вкладка успела его увидеть в /api/ping и закрыться, потом выходим."""
        self.state.closing = True
        self._json({"ok": True})

        def bye():
            time.sleep(SHUTDOWN_GRACE)
            os.kill(os.getpid(), signal.SIGTERM)

        threading.Thread(target=bye, name="shutdown", daemon=True).start()

    # ------------------------------------------------------------- картинки

    def _upload_asset(self):
        """Картинка из буфера. Не храним присланные байты: перекодируем
        через Pillow — тогда в assets заведомо лежит то, что откроется
        на рендере, и ничего постороннего внутрь файла не проедет."""
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_ASSET:
            return self._json({"error": "пусто или больше 20 МБ"}, 413)
        data = self.rfile.read(n)
        try:
            im = Image.open(io.BytesIO(data))
            im.load()
        except Exception:
            return self._json({"error": "это не картинка"}, 415)

        as_jpeg = (im.format or "").upper() in ("JPEG", "MPO") and im.mode in ("RGB", "L")
        buf = io.BytesIO()
        if as_jpeg:
            im.convert("RGB").save(buf, "JPEG", quality=92, optimize=True)
        else:
            im.convert("RGBA").save(buf, "PNG", optimize=True)
        blob = buf.getvalue()

        name = hashlib.sha1(blob).hexdigest()[:16] + (".jpg" if as_jpeg else ".png")
        path = paths.assets_dir(self.state.review["id"]) / name
        if not path.exists():
            path.write_bytes(blob)
        return self._json({"asset": name, "w": im.width, "h": im.height})

    def _thumb(self, cid: str):
        st = self.state
        with st.lock:
            c = next((x for x in st.review["comments"] if x["id"] == cid), None)
        if c is None:
            return self._send(404, b"no such comment")
        rid = st.review["id"]
        try:
            out = render.render_comment(
                st.info.path,
                c,
                paths.thumbs_dir(rid) / f"{cid}.jpg",
                st.info.fps,
                max_width=420,
                clean_cache=paths.frames_dir(rid),
                assets=paths.assets_dir(rid),
            )
        except Exception as exc:
            return self._send(500, str(exc).encode("utf-8"))
        return self._file(out, "image/jpeg")

    def _clean_frame(self, t: float):
        st = self.state
        rid = st.review["id"]
        frame = tc.frame_of(t, st.info.fps)
        out = paths.frames_dir(rid) / f"clean-f{frame}.png"
        try:
            if not out.exists():
                media.extract_frame(st.info.path, tc.seek_time(frame, st.info.fps), out)
        except Exception as exc:
            return self._send(500, str(exc).encode("utf-8"))
        return self._file(out, "image/png")


class QuietServer(ThreadingHTTPServer):
    """Браузер обрывает range-запросы видео на каждой перемотке —
    это нормально, и сыпать из-за этого traceback в лог не надо."""

    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def lan_ips() -> list:
    """Адреса машины в локальной сети, физические интерфейсы впереди.

    Маршрут по умолчанию легко уводит в VPN (utunN), и его адрес с телефона
    в той же комнате недоступен — поэтому сначала спрашиваем enN, а адрес
    маршрута добавляем лишь запасным вариантом.
    """
    found = []
    for n in range(6):
        try:
            cp = subprocess.run(["ipconfig", "getifaddr", f"en{n}"],
                                capture_output=True, text=True, timeout=2)
        except (OSError, subprocess.SubprocessError):
            continue
        ip = (cp.stdout or "").strip()
        if cp.returncode == 0 and ip and ip not in found:
            found.append(ip)

    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))     # ничего не шлёт, лишь выбирает интерфейс
        ip = s.getsockname()[0]
        if ip and ip not in found:
            found.append(ip)
    except OSError:
        pass
    finally:
        s.close()
    return found


TUNNEL_URL = re.compile(r"https://[a-z0-9][a-z0-9-]*\.trycloudflare\.com")
TUNNEL_READY = re.compile(r"Registered tunnel connection|Connection [0-9a-f-]+ registered")


def _drain(proc, log):
    """Забитая труба останавливает cloudflared, поэтому вывод читаем всегда."""
    try:
        for line in proc.stdout:
            if log:
                log.write(line)
                log.flush()
    except (ValueError, OSError):
        pass
    finally:
        if log:
            log.close()


def _tunnel_attempt(exe: str, port: int, protocol: str, log, timeout: float):
    """Одна попытка поднять quick tunnel. (процесс, url) либо (None, причина)."""
    args = [exe, "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{port}"]
    if protocol:
        args += ["--protocol", protocol]
    if log:
        log.write(f"\n=== попытка: protocol={protocol or 'auto'} ===\n")
        log.flush()

    proc = subprocess.Popen(
        args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL, text=True, bufsize=1,
    )
    url, deadline = "", time.time() + timeout
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                break
            continue
        if log:
            log.write(line)
            log.flush()
        if not url:
            m = TUNNEL_URL.search(line)
            if m:
                url = m.group(0)
        if url and TUNNEL_READY.search(line):
            threading.Thread(target=_drain, args=(proc, log), daemon=True).start()
            return proc, url

    proc.terminate()
    return None, url


def start_tunnel(port: int, log_path=None, timeout: float = 45.0):
    """Публичная ссылка через cloudflared quick tunnel.
    Возвращает (процесс, url) либо (None, причина).

    Две тонкости, обе выяснились на живом запуске:
    ссылку cloudflared печатает сразу, а соединение с краем поднимает позже —
    отдать её в этот момент значит выдать ссылку, по которой прилетит 530;
    и при закрытом UDP (обычное дело под VPN) он бесконечно долбится в QUIC,
    хотя сам же в прогоне пишет suggested_protocol=http2. Поэтому ждём
    регистрации соединения и при неудаче повторяем явным http2.
    """
    exe = shutil.which("cloudflared")
    if not exe:
        return None, "cloudflared не установлен: brew install cloudflared"
    log = None
    if log_path:
        try:
            log = open(log_path, "a", encoding="utf-8")
        except OSError:
            log = None

    saw_url = False
    for protocol in (None, "http2"):
        proc, got = _tunnel_attempt(exe, port, protocol, log, timeout)
        if proc:
            return proc, got
        saw_url = saw_url or bool(got)

    if log:
        log.close()
    if saw_url:
        return None, ("cloudflared дал ссылку, но соединение не поднялось даже "
                      "по http2 — похоже, сеть режет исходящее к Cloudflare")
    return None, "не дождался ссылки от cloudflared"


def serve(review: dict, info: media.MediaInfo, pb: media.Playback, port: int = 0,
          token: str = "", host: str = "127.0.0.1") -> tuple:
    """Поднимает сервер в демон-потоке. Возвращает (httpd, state, path).

    host="127.0.0.1" — только эта машина; "0.0.0.0" — видно всей локалке,
    и тогда токен в ссылке остаётся единственной защитой.
    """
    token = token or secrets.token_urlsafe(12)
    port = port or free_port()
    state = State(review, info, pb, token)

    handler = type("BoundHandler", (Handler,), {"state": state})
    httpd = QuietServer((host, port), handler)
    threading.Thread(target=httpd.serve_forever, name="http", daemon=True).start()

    return httpd, state, f"/r/{review['id']}?t={token}"


def request_shutdown(rt: dict, timeout: float = 2.0) -> bool:
    """Попросить работающий сервис закрыться по-хорошему (с закрытием вкладки).
    rt — runtime.json. True, если сервис принял просьбу."""
    import urllib.request
    port, token = rt.get("port"), rt.get("token")
    if not port or not token:
        return False
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/shutdown", data=b"{}",
                                 method="POST", headers={"X-Review-Token": token})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


def wait_gone(pid, timeout: float = 4.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            os.kill(int(pid), 0)
        except (OSError, ValueError, TypeError):
            return True
        time.sleep(0.1)
    return False
