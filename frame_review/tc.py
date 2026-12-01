"""Тайм-коды. Считаем без drop-frame: кадры нумеруются подряд,
метка собирается по номинальному fps (29.97 -> 30). Для ревью важнее
попадание в кадр, чем совпадение с часами эфира.
"""


def nominal_fps(fps: float) -> int:
    n = int(round(fps or 0))
    return n if n > 0 else 25


def frame_of(t: float, fps: float) -> int:
    """Номер кадра, в котором находится момент t. Floor, а не round:
    кадр N занимает [N/fps, (N+1)/fps)."""
    return max(0, int((t * (fps or 25)) + 1e-6))


def time_of(frame: int, fps: float) -> float:
    """Время СЕРЕДИНЫ кадра — для браузера: <video>.currentTime = t
    показывает кадр, внутри которого лежит t."""
    return (max(0, frame) + 0.5) / (fps or 25)


def seek_time(frame: int, fps: float) -> float:
    """Время для `ffmpeg -ss` — чуть РАНЬШЕ начала кадра.

    У ffmpeg другая семантика, чем у <video>: он отдаёт первый кадр с
    pts >= T, а не кадр, внутри которого лежит T. Поэтому середина кадра
    (N+0.5)/fps достанет кадр N+1. Берём (N-0.25)/fps: кадра N-1 это уже
    не захватит, а запас в четверть кадра переживает любую погрешность float.
    """
    return max(0.0, (max(0, frame) - 0.25) / (fps or 25))


def snap(t: float, fps: float) -> float:
    """Притянуть произвольный момент к середине своего кадра."""
    return time_of(frame_of(t, fps), fps)


def fmt_tc(frame: int, fps: float, start_frame: int = 0) -> str:
    n = nominal_fps(fps)
    f = max(0, frame + start_frame)
    return "%02d:%02d:%02d:%02d" % (
        f // (n * 3600),
        (f // (n * 60)) % 60,
        (f // n) % 60,
        f % n,
    )


def parse_tc(tc: str, fps: float) -> int:
    """'01:00:00:00' -> номер кадра. Терпит 'HH:MM:SS' и 'MM:SS'."""
    parts = [p for p in str(tc).replace(";", ":").split(":") if p != ""]
    if not parts:
        return 0
    n = nominal_fps(fps)
    nums = [int(float(p)) for p in parts]
    frames = 0
    if len(nums) == 4:
        h, m, s, f = nums
    elif len(nums) == 3:
        h, m, s, f = 0, nums[0], nums[1], nums[2]
    elif len(nums) == 2:
        h, m, s, f = 0, 0, nums[0], nums[1]
    else:
        h, m, s, f = 0, 0, nums[0], 0
    frames = ((h * 60 + m) * 60 + s) * n + f
    return frames


def fmt_dur(seconds: float) -> str:
    s = int(round(seconds or 0))
    h, m, s = s // 3600, (s // 60) % 60, s % 60
    return ("%d:%02d:%02d" % (h, m, s)) if h else ("%d:%02d" % (m, s))
