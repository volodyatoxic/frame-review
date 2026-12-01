"""Разбор медиа и всё, что делает ffmpeg: прокси для браузера и выемка кадра.

Браузер не играет ProRes/HEVC/DNxHD и h264 в профилях 10bit/422. Поэтому:
  direct    — отдаём исходник как есть (mp4/webm с h264/vp9/av1, yuv420p);
  remux     — контейнер не тот, но поток годный: -c copy, почти мгновенно;
  transcode — жмём прокси h264_videotoolbox (аппаратно, быстрее реалтайма).

Тайм-коды и кадры при этом ВСЕГДА считаются по оригиналу, не по прокси.
"""

import json
import re
import shutil
import subprocess
import threading
from dataclasses import dataclass, asdict, field
from pathlib import Path

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
FFPROBE = shutil.which("ffprobe") or "ffprobe"

WEB_CONTAINERS = {".mp4", ".m4v", ".webm"}
WEB_VCODECS = {"h264", "vp8", "vp9", "av1"}
WEB_ACODECS = {"aac", "mp3", "opus", "vorbis", "flac", ""}
WEB_PIXFMTS = {"yuv420p", "yuvj420p"}


class MediaError(RuntimeError):
    pass


@dataclass
class MediaInfo:
    path: str = ""
    size: int = 0
    mtime: float = 0.0
    duration: float = 0.0
    fps: float = 25.0
    width: int = 0
    height: int = 0
    vcodec: str = ""
    acodec: str = ""
    pix_fmt: str = ""
    profile: str = ""
    container: str = ""
    start_tc: str = ""
    start_frame: int = 0
    mode: str = "direct"  # direct | remux | transcode
    has_audio: bool = False

    def to_dict(self):
        return asdict(self)


def _run(args: list, **kw) -> subprocess.CompletedProcess:
    return subprocess.run(
        args, capture_output=True, text=True, stdin=subprocess.DEVNULL, **kw
    )


def _fps_from(stream: dict) -> float:
    for key in ("avg_frame_rate", "r_frame_rate"):
        val = stream.get(key) or ""
        if "/" in val:
            num, den = val.split("/", 1)
            try:
                num, den = float(num), float(den)
                if den > 0 and num > 0:
                    return num / den
            except ValueError:
                pass
    return 25.0


def probe(path) -> MediaInfo:
    p = Path(path).expanduser().resolve()
    if not p.exists():
        raise MediaError(f"файл не найден: {p}")
    cp = _run(
        [FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(p)]
    )
    if cp.returncode != 0:
        raise MediaError(f"ffprobe не смог прочитать файл:\n{cp.stderr.strip()}")
    data = json.loads(cp.stdout or "{}")
    streams = data.get("streams") or []
    fmt = data.get("format") or {}
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if video is None:
        raise MediaError(f"в файле нет видеодорожки: {p}")

    st = p.stat()
    info = MediaInfo(
        path=str(p),
        size=st.st_size,
        mtime=st.st_mtime,
        duration=float(fmt.get("duration") or video.get("duration") or 0.0),
        fps=_fps_from(video),
        width=int(video.get("width") or 0),
        height=int(video.get("height") or 0),
        vcodec=(video.get("codec_name") or "").lower(),
        acodec=(audio.get("codec_name") or "").lower() if audio else "",
        pix_fmt=(video.get("pix_fmt") or "").lower(),
        profile=str(video.get("profile") or ""),
        container=p.suffix.lower(),
        has_audio=audio is not None,
    )

    tags = {**(fmt.get("tags") or {}), **(video.get("tags") or {})}
    for key in ("timecode", "TIMECODE", "time_code"):
        if tags.get(key):
            info.start_tc = str(tags[key])
            break
    if info.start_tc:
        from .tc import parse_tc

        info.start_frame = parse_tc(info.start_tc, info.fps)

    info.mode = _playback_mode(info)
    return info


def _playback_mode(info: MediaInfo) -> str:
    profile = info.profile.lower()
    stream_ok = (
        info.vcodec in WEB_VCODECS
        and info.pix_fmt in WEB_PIXFMTS
        and not any(bad in profile for bad in ("10", "422", "444", "predictive"))
        and info.acodec in WEB_ACODECS
    )
    if not stream_ok:
        return "transcode"
    return "direct" if info.container in WEB_CONTAINERS else "remux"


# --------------------------------------------------------------------------- прокси


@dataclass
class Playback:
    """Состояние того файла, который реально отдаём браузеру."""

    kind: str = "source"  # source | proxy
    state: str = "ready"  # ready | building | failed
    progress: float = 1.0
    file: str = ""
    error: str = ""
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def to_dict(self):
        with self._lock:
            return {
                "kind": self.kind,
                "state": self.state,
                "progress": round(self.progress, 3),
                "file": self.file,
                "error": self.error,
            }

    def set(self, **kw):
        with self._lock:
            for k, v in kw.items():
                setattr(self, k, v)


def _proxy_bitrate(width: int) -> str:
    if width > 2560:
        return "16M"
    if width > 1280:
        return "8M"
    return "4M"


def _transcode_args(info: MediaInfo, out: Path, hw: bool) -> list:
    args = [FFMPEG, "-y", "-hide_banner", "-nostdin", "-i", info.path, "-map", "0:v:0"]
    if info.has_audio:
        args += ["-map", "0:a:0"]
    if hw:
        args += ["-c:v", "h264_videotoolbox", "-b:v", _proxy_bitrate(info.width)]
    else:
        args += ["-c:v", "libx264", "-crf", "22", "-preset", "veryfast"]
    # вниз до 1080p по длинной стороне, -2 держит чётность для yuv420p
    args += ["-vf", "scale=w=min(1920\\,iw):h=-2", "-pix_fmt", "yuv420p"]
    if info.has_audio:
        args += ["-c:a", "aac", "-b:a", "160k", "-ac", "2"]
    args += ["-movflags", "+faststart", "-progress", "pipe:1", "-nostats", str(out)]
    return args


def _remux_args(info: MediaInfo, out: Path) -> list:
    args = [FFMPEG, "-y", "-hide_banner", "-nostdin", "-i", info.path, "-map", "0:v:0"]
    if info.has_audio:
        args += ["-map", "0:a:0"]
    args += ["-c", "copy", "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", str(out)]
    return args


def prepare_playback(info: MediaInfo, cache: Path, pb: Playback = None) -> Playback:
    """Готовит файл для браузера. Для transcode/remux гонит ffmpeg в фоне,
    складывая прогресс в Playback — UI его опрашивает и рисует полосу."""
    pb = pb or Playback()
    if info.mode == "direct":
        pb.set(kind="source", state="ready", progress=1.0, file=info.path, error="")
        return pb

    out = cache / ("proxy.mp4" if info.mode == "transcode" else "remux.mp4")
    if out.exists() and out.stat().st_size > 0 and out.stat().st_mtime >= info.mtime:
        pb.set(kind="proxy", state="ready", progress=1.0, file=str(out), error="")
        return pb

    pb.set(kind="proxy", state="building", progress=0.0, file=str(out), error="")

    def worker():
        hw = info.mode == "transcode"
        attempts = [_remux_args(info, out)] if info.mode == "remux" else [
            _transcode_args(info, out, hw=True),
            _transcode_args(info, out, hw=False),
        ]
        last_err = ""
        for args in attempts:
            try:
                ok, err = _run_with_progress(args, info.duration, pb)
            except OSError as exc:
                ok, err = False, str(exc)
            if ok:
                pb.set(state="ready", progress=1.0, error="")
                return
            last_err = err
            pb.set(progress=0.0)
        pb.set(state="failed", error=(last_err or "ffmpeg не справился")[-800:])

    threading.Thread(target=worker, name="proxy", daemon=True).start()
    return pb


_TIME_RE = re.compile(r"out_time_(?:ms|us)=(\d+)")


def _run_with_progress(args: list, duration: float, pb: Playback):
    proc = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdin=subprocess.DEVNULL,
        text=True,
        bufsize=1,
    )
    for line in proc.stdout:
        m = _TIME_RE.search(line)
        if m and duration > 0:
            # ffmpeg зовёт это out_time_ms, но пишет микросекунды
            done = int(m.group(1)) / 1_000_000.0
            pb.set(progress=max(0.0, min(0.995, done / duration)))
    proc.wait()
    err = (proc.stderr.read() or "").strip() if proc.stderr else ""
    return proc.returncode == 0, err


# --------------------------------------------------------------------------- кадры


def extract_frame(src: str, t: float, out: Path) -> Path:
    """Точный кадр в полном разрешении оригинала.

    -ss перед -i в ffmpeg 7 — быстрый и при этом точный seek: прыгает на
    ключевой кадр и доматывает декодером до нужного PTS.
    """
    out.parent.mkdir(parents=True, exist_ok=True)
    cp = _run(
        [
            FFMPEG, "-y", "-hide_banner", "-nostdin",
            "-ss", f"{max(0.0, t):.6f}",
            "-i", str(src),
            "-frames:v", "1",
            "-update", "1",
            str(out),
        ]
    )
    if cp.returncode != 0 or not out.exists():
        raise MediaError(f"не достался кадр на {t:.3f}s:\n{cp.stderr.strip()[-500:]}")
    return out
