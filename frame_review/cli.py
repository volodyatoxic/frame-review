"""CLI: review open / get / list / close / clean / archive + cut / cut-get / cuts."""

import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import cut, media, paths, report, server, store
from .tc import fmt_dur

USE_COLOR = sys.stdout.isatty() and not os.environ.get("NO_COLOR")


def c(code: str, text: str) -> str:
    return f"\033[{code}m{text}\033[0m" if USE_COLOR else text


def bold(t): return c("1", t)
def dim(t): return c("2", t)
def green(t): return c("32", t)
def red(t): return c("31", t)
def cyan(t): return c("36", t)
def yellow(t): return c("33", t)


def die(msg: str, code: int = 1):
    print(red("✗ ") + msg, file=sys.stderr)
    raise SystemExit(code)


# --------------------------------------------------------------------- open


def cmd_open(args) -> int:
    try:
        info = media.probe(args.file)
    except media.MediaError as exc:
        die(str(exc))

    parent = None
    if args.from_:
        try:
            parent = store.resolve_id(args.from_)
        except (FileNotFoundError, ValueError) as exc:
            die(str(exc))

    gone = paths.sweep(keep={r["id"] for r in store.list_reviews() if r["running"]})
    review = store.new_review(info, title=args.title, parent=parent)
    store.save(review)
    rid = review["id"]

    mode_note = {
        "direct": "играет как есть",
        "remux": "меняем контейнер (-c copy, быстро)",
        "transcode": f"жмём прокси h264 из {info.vcodec}",
    }[info.mode]

    print()
    print(bold(review["title"]))
    print(dim("  " + " · ".join([
        f"{info.width}×{info.height}",
        f"{info.fps:.4g} fps",
        fmt_dur(info.duration),
        info.vcodec or "?",
        mode_note,
    ])))
    if parent:
        print(dim(f"  предыдущая версия: {parent}"))
    if gone:
        print(dim(f"  кэш подметён: {len(gone)} стар. ревью"))

    if args.wait:
        return _serve_blocking(review, info, args, rid)
    return _serve_detached(review, info, args, rid)


def _start(review, info, args):
    cache = paths.cache_dir(review["id"])
    pb = media.prepare_playback(info, cache)
    port = args.port or server.free_port()
    network = bool(getattr(args, "network", False))
    public = bool(getattr(args, "public", False))
    # публичная ссылка живёт в интернете — токен там длиннее
    token = secrets.token_urlsafe(24 if public else 12)
    host = "0.0.0.0" if network else "127.0.0.1"
    httpd, state, path = server.serve(review, info, pb, port=port, token=token, host=host)

    urls = {"local": f"http://127.0.0.1:{port}{path}"}
    if network:
        urls["lan"] = [f"http://{ip}:{port}{path}" for ip in server.lan_ips()]
    tunnel = None
    if public:
        tunnel, got = server.start_tunnel(port, log_path=cache / "tunnel.log")
        if tunnel:
            urls["public"] = got + path
        else:
            # причину кладём в runtime: сервер может быть отцеплен,
            # и его stdout пользователь не увидит
            urls["public_error"] = got

    primary = urls.get("public") or (urls.get("lan") or [None])[0] or urls["local"]
    store.write_runtime(review["id"], port, token, primary, urls=urls,
                        tunnel_pid=tunnel.pid if tunnel else None)
    if not args.no_open:
        try:
            subprocess.Popen(["open", urls["local"]],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass
    return httpd, state, urls


def _print_urls(urls: dict, rid: str):
    print()
    print("  " + cyan(urls["local"]) + dim("   эта машина"))
    for u in urls.get("lan") or []:
        print("  " + cyan(u) + dim("   локальная сеть"))
    if urls.get("public"):
        print("  " + cyan(urls["public"]) + dim("   интернет"))
    elif urls.get("public_error"):
        print("  " + red("публичной ссылки нет: ") + urls["public_error"])
    if urls.get("lan") or urls.get("public"):
        print(dim("  пропуск — токен в самой ссылке: у кого ссылка, у того и доступ"))
    print(dim(f"  id: {rid}"))


def _serve_blocking(review, info, args, rid) -> int:
    httpd, state, urls = _start(review, info, args)
    _print_urls(urls, rid)
    print()
    print(yellow("  Жду правок.") + dim(" Кнопка «Отправить агенту» в браузере завершит эту команду."))
    print(dim("  Ctrl-C — выйти, не дожидаясь (правки останутся, забрать: review get)"))
    print()
    t0 = time.time()
    try:
        while not state.submitted.wait(0.4):
            if args.timeout and (time.time() - t0) > args.timeout * 60:
                print(dim("  вышло время ожидания"))
                store.clear_runtime(rid)
                return 2
    except KeyboardInterrupt:
        print()
        print(dim("  прервано; правки не потеряны: ") + bold(f"review get {rid}"))
        store.clear_runtime(rid)
        return 130

    review = store.load(rid)
    out = report.bundle(review)
    _close_tab(state)
    store.clear_runtime(rid)
    print(green("  ✓ правки получены"))
    print()
    _print_bundle(review, out, with_md=True)
    return 0


def _close_tab(state):
    """Правки забраны — поднимаем флаг и даём вкладке секунду-другую его
    увидеть: она закроется сама, а не останется висеть мёртвой."""
    state.closing = True
    time.sleep(server.SHUTDOWN_GRACE)


def _serve_detached(review, info, args, rid) -> int:
    """Поднять сервер отдельным процессом и сразу вернуть управление агенту."""
    log = paths.cache_dir(rid) / "server.log"
    cmd = [sys.executable, "-m", "frame_review", "_serve", rid]
    if args.port:
        cmd += ["--port", str(args.port)]
    if args.no_open:
        cmd += ["--no-open"]
    if getattr(args, "network", False):
        cmd += ["--network"]
    if getattr(args, "public", False):
        cmd += ["--public"]
    with log.open("ab") as fh:
        subprocess.Popen(cmd, stdout=fh, stderr=fh, stdin=subprocess.DEVNULL,
                         start_new_session=True)

    if getattr(args, "public", False):
        print(dim("  поднимаю публичную ссылку, это до минуты…"))
    for _ in range(1100):         # туннелю нужно время на рукопожатие
        rt = store.runtime(rid)
        if rt.get("url"):
            _print_urls(rt.get("urls") or {"local": rt["url"]}, rid)
            print()
            print(dim("  Правки забрать: ") + bold(f"review get {rid}"))
            print(dim("  Остановить сервис: ") + bold(f"review close {rid}"))
            print()
            return 0
        time.sleep(0.1)
    die(f"сервер не поднялся, лог: {log}")


def cmd_serve(args) -> int:
    """Внутренняя команда: тело отцепленного сервера."""
    rid = store.resolve_id(args.id)
    review = store.load(rid)
    info = media.probe((review.get("source") or {}).get("path"))
    ns = argparse.Namespace(port=args.port, no_open=args.no_open,
                            network=args.network, public=args.public)
    httpd, state, urls = _start(review, info, ns)
    print(f"serving {urls}", flush=True)
    try:
        state.submitted.wait()
        review = store.load(rid)
        out = report.bundle(review)
        print(f"submitted -> {out}", flush=True)
        state.submitted.clear()
        while True:          # после отправки остаёмся жить: можно вернуться к правкам
            state.submitted.wait()
            review = store.load(rid)
            print(f"submitted -> {report.bundle(review)}", flush=True)
            state.submitted.clear()
    except KeyboardInterrupt:
        pass
    finally:
        store.clear_runtime(rid)
    return 0


# --------------------------------------------------------------------- get


def _print_bundle(review: dict, out: Path, with_md: bool = True):
    md = out / "FEEDBACK.md"
    print(bold("FEEDBACK: ") + str(md))
    pngs = sorted((out / "frames").glob("c*.png"))
    if pngs:
        print(dim(f"  картинок: {len(pngs)} в {out / 'frames'}"))
    print()
    if with_md and md.exists():
        print(md.read_text(encoding="utf-8"))


def cmd_get(args) -> int:
    try:
        rid = store.resolve_id(args.id)
    except (FileNotFoundError, ValueError) as exc:
        die(str(exc))
    review = store.load(rid)

    if args.json:
        print(json.dumps(review, ensure_ascii=False, indent=2))
        return 0

    src = (review.get("source") or {}).get("path") or ""
    if not Path(src).exists():
        print(yellow("⚠ исходник не найден, картинки не собрать: ") + src, file=sys.stderr)
        print(dim("  текст правок ниже актуален"), file=sys.stderr)

    out = report.bundle(review, max_width=args.width or 0)
    if review.get("status") != "submitted":
        print(yellow(f"⚠ ревью ещё не отправлено ({len(review.get('comments') or [])} комм.) — "
                     "показываю, что есть"))
        print()
    _print_bundle(review, out, with_md=not args.quiet)
    if args.close and store.stop(rid):
        print(dim(f"сервис закрыт: {rid}"))
    return 0



# --------------------------------------------------------------------- cut


def cmd_cut(args) -> int:
    try:
        session = cut.new_cut(args.files, title=args.title, out=args.out)
    except (FileNotFoundError, ValueError) as exc:
        die(str(exc))
    cut.save(session)
    cid = session["id"]
    print()
    print(bold(session["title"]))
    for img in session["images"]:
        print(dim(f"  {img['name']} · {img['w']}×{img['h']}"))
    print(dim("  результат: " + cut.export_dir(session)))
    if args.wait:
        return _cut_blocking(session, args)
    return _cut_detached(session, args)


def _cut_start(session, args):
    port = args.port or server.free_port()
    network = bool(getattr(args, "network", False))
    public = bool(getattr(args, "public", False))
    token = secrets.token_urlsafe(24 if public else 12)
    host = "0.0.0.0" if network else "127.0.0.1"
    httpd, state, path = cut.serve(session, port=port, token=token, host=host)
    urls = {"local": f"http://127.0.0.1:{port}{path}"}
    if network:
        urls["lan"] = [f"http://{ip}:{port}{path}" for ip in server.lan_ips()]
    tunnel = None
    if public:
        tunnel, got = server.start_tunnel(port, log_path=paths.cache_dir(session["id"]) / "tunnel.log")
        if tunnel:
            urls["public"] = got + path
        else:
            urls["public_error"] = got
    primary = urls.get("public") or (urls.get("lan") or [None])[0] or urls["local"]
    cut.write_runtime(session["id"], port, token, primary, urls=urls,
                      tunnel_pid=tunnel.pid if tunnel else None)
    if not args.no_open:
        try:
            subprocess.Popen(["open", urls["local"]],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass
    return httpd, state, urls


def _cut_blocking(session, args) -> int:
    cid = session["id"]
    httpd, state, urls = _cut_start(session, args)
    _print_urls(urls, cid)
    print()
    print(yellow("  Жду вырезок.") + dim(" Кнопка «Отправить агенту» в браузере завершит эту команду."))
    print(dim(f"  Ctrl-C — выйти, не дожидаясь (слои сохраняются, забрать: review cut-get {cid})"))
    print()
    t0 = time.time()
    try:
        while not state.submitted.wait(0.4):
            if args.timeout and (time.time() - t0) > args.timeout * 60:
                print(dim("  вышло время ожидания"))
                cut.clear_runtime(cid)
                return 2
    except KeyboardInterrupt:
        print()
        print(dim("  прервано; слои не потеряны: ") + bold(f"review cut-get {cid}"))
        cut.clear_runtime(cid)
        return 130
    session = cut.load(cid)
    root = state.export_root or cut.export(session)
    _close_tab(state)
    cut.clear_runtime(cid)
    print(green("  ✓ вырезки получены"))
    print()
    print(cut.summary(session, root))
    return 0


def _cut_detached(session, args) -> int:
    cid = session["id"]
    log = paths.cache_dir(cid) / "server.log"
    cmd = [sys.executable, "-m", "frame_review", "_cutserve", cid]
    if args.port:
        cmd += ["--port", str(args.port)]
    for flag in ("no_open", "network", "public"):
        if getattr(args, flag, False):
            cmd += ["--" + flag.replace("_", "-")]
    with log.open("ab") as fh:
        subprocess.Popen(cmd, stdout=fh, stderr=fh, stdin=subprocess.DEVNULL,
                         start_new_session=True)
    for _ in range(1100):
        rt = cut.runtime(cid)
        if rt.get("url"):
            _print_urls(rt.get("urls") or {"local": rt["url"]}, cid)
            print()
            print(dim("  Вырезки забрать: ") + bold(f"review cut-get {cid}"))
            print(dim("  Остановить сервис: ") + bold(f"review close {cid}"))
            print()
            return 0
        time.sleep(0.1)
    die(f"сервер не поднялся, лог: {log}")


def cmd_cutserve(args) -> int:
    cid = cut.resolve_id(args.id)
    session = cut.load(cid)
    ns = argparse.Namespace(port=args.port, no_open=args.no_open,
                            network=args.network, public=args.public)
    httpd, state, urls = _cut_start(session, ns)
    print(f"serving {urls}", flush=True)
    try:
        while True:          # после отправки живём дальше: можно вернуться и дорезать
            state.submitted.wait()
            print(f"submitted -> {state.export_root}", flush=True)
            state.submitted.clear()
    except KeyboardInterrupt:
        pass
    finally:
        cut.clear_runtime(cid)
    return 0


def cmd_cut_get(args) -> int:
    try:
        cid = cut.resolve_id(args.id)
    except (FileNotFoundError, ValueError) as exc:
        die(str(exc))
    session = cut.load(cid)
    if args.json:
        print(json.dumps(session, ensure_ascii=False, indent=2))
        return 0
    if session.get("status") != "submitted":
        print(yellow("⚠ вырезки ещё не отправлены — собираю то, что сохранено"))
        print()
    root = cut.export(session)
    print(cut.summary(session, root))
    if args.close and cut.stop(cid):
        print(dim(f"сервис закрыт: {cid}"))
    return 0


def cmd_cuts(args) -> int:
    rows = cut.list_cuts()
    if not rows:
        print(dim("сессий вырезок пока нет"))
        return 0
    for r in rows[: args.limit]:
        mark = green("●") if r["running"] else dim("○")
        status = green("отправлено") if r["status"] == "submitted" else yellow("режется")
        print(f"{mark} {bold(r['id'])}")
        print(f"   {r['title']} · фото {r['images']} · слоёв {r['layers']} · {status}")
        print(dim(f"   → {r['out']}"))
        if r["running"] and r["url"]:
            print("   " + cyan(r["url"]))
    return 0


# --------------------------------------------------------------------- прочее


def cmd_list(args) -> int:
    rows = store.list_reviews()
    if not rows:
        print(dim("ревью пока нет"))
        return 0
    for r in rows[: args.limit]:
        mark = green("●") if r["running"] else dim("○")
        status = green("отправлено") if r["status"] == "submitted" else yellow("правится")
        size = f" · кэш {paths.human_size(r['cache'])}" if r["cache"] else ""
        print(f"{mark} {bold(r['id'])}")
        print(f"   {r['title']} · {r['comments']} комм. · {status}{size}")
        if r["running"] and r["url"]:
            print("   " + cyan(r["url"]))
    return 0


def cmd_close(args) -> int:
    if args.all:
        targets = [r["id"] for r in store.list_reviews() if r["running"]]
        targets += [r["id"] for r in cut.list_cuts() if r["running"]]
    elif args.id.startswith("cut-") or args.id == "cut":
        try:
            targets = [cut.resolve_id(None if args.id == "cut" else args.id)]
        except (FileNotFoundError, ValueError) as exc:
            die(str(exc))
    else:
        try:
            targets = [store.resolve_id(args.id)]
        except (FileNotFoundError, ValueError) as exc:
            die(str(exc))
    if not targets:
        print(dim("нечего останавливать"))
        return 0
    for rid in targets:
        stopper = cut.stop if rid.startswith("cut-") else store.stop
        print((green("остановлено ") if stopper(rid) else dim("не запущено ")) + rid)
    return 0


def cmd_clean(args) -> int:
    before = paths.dir_size(paths.CACHE) if paths.CACHE.exists() else 0
    if args.all:
        running = {r["id"] for r in store.list_reviews() if r["running"]}
        gone = []
        for d in (paths.CACHE.iterdir() if paths.CACHE.exists() else []):
            if d.is_dir() and d.name not in running:
                shutil.rmtree(d, ignore_errors=True)
                gone.append(d.name)
    else:
        gone = paths.sweep(days=args.days)
    after = paths.dir_size(paths.CACHE) if paths.CACHE.exists() else 0
    print(f"снесено ревью: {len(gone)}, освобождено {paths.human_size(max(0, before - after))}")
    print(dim(f"кэш: {paths.CACHE} ({paths.human_size(after)})"))
    print(dim(f"текст правок цел: {paths.REVIEWS}"))
    return 0


def cmd_archive(args) -> int:
    rid = store.resolve_id(args.id)
    review = store.load(rid)
    out = report.bundle(review, max_width=args.width or 0)
    dest = Path(args.to).expanduser().resolve() / rid
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(out, dest, ignore=shutil.ignore_patterns("*.id", "proxy.mp4",
                                                             "remux.mp4", "server.log",
                                                             "clean-*.png", "thumbs"))
    shutil.copy2(paths.review_file(rid), dest / "review.json")
    print(green("✓ ") + str(dest))
    return 0


# --------------------------------------------------------------------- парсер


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="review",
        description="Локальное видео-ревью: тайм-коды, комментарии и рисование поверх кадра. "
                    "Плюс редактор вырезок из фото (review cut).",
    )
    # metavar вместо {open,get,...}: иначе служебный _serve лезет в справку
    sub = p.add_subparsers(dest="cmd", metavar="КОМАНДА")

    o = sub.add_parser("open", help="открыть видео на ревью в браузере")
    o.add_argument("file")
    o.add_argument("--wait", action="store_true",
                   help="держать команду до кнопки «Отправить агенту» и напечатать правки")
    o.add_argument("--title", default="", help="название ревью")
    o.add_argument("--from", dest="from_", default="", metavar="ID",
                   help="это новая версия предыдущего ревью")
    o.add_argument("--no-open", action="store_true", help="не открывать браузер")
    o.add_argument("--network", action="store_true",
                   help="пустить всю локальную сеть (пропуск — токен в ссылке)")
    o.add_argument("--public", action="store_true",
                   help="публичная ссылка в интернет через cloudflared")
    o.add_argument("--port", type=int, default=0)
    o.add_argument("--timeout", type=int, default=0, metavar="МИН",
                   help="с --wait: сдаться через N минут")
    o.set_defaults(func=cmd_open)

    s = sub.add_parser("_serve")  # без help — не показывается в справке
    s.add_argument("id")
    s.add_argument("--port", type=int, default=0)
    s.add_argument("--no-open", action="store_true")
    s.add_argument("--network", action="store_true")
    s.add_argument("--public", action="store_true")
    s.set_defaults(func=cmd_serve)

    g = sub.add_parser("get", help="собрать правки: FEEDBACK.md + картинки")
    g.add_argument("id", nargs="?", default="latest")
    g.add_argument("--json", action="store_true", help="выдать review.json целиком")
    g.add_argument("--width", type=int, default=0, help="ужать картинки до N px по ширине")
    g.add_argument("--quiet", action="store_true", help="только пути, без текста правок")
    g.add_argument("--close", action="store_true",
                   help="забрав правки, погасить сервис — вкладка в браузере закроется сама")
    g.set_defaults(func=cmd_get)

    ls = sub.add_parser("list", help="список ревью")
    ls.add_argument("--limit", type=int, default=20)
    ls.set_defaults(func=cmd_list)

    cl = sub.add_parser("close", help="остановить веб-сервис (ревью или вырезки); вкладка закроется сама")
    cl.add_argument("id", nargs="?", default="latest")
    cl.add_argument("--all", action="store_true")
    cl.set_defaults(func=cmd_close)

    cn = sub.add_parser("clean", help="подмести кэш картинок и прокси")
    cn.add_argument("--days", type=int, default=paths.TTL_DAYS)
    cn.add_argument("--all", action="store_true", help="снести весь кэш, кроме активных")
    cn.set_defaults(func=cmd_clean)

    ar = sub.add_parser("archive", help="заморозить картинки ревью в указанную папку")
    ar.add_argument("id")
    ar.add_argument("--to", required=True)
    ar.add_argument("--width", type=int, default=0)
    ar.set_defaults(func=cmd_archive)

    ct = sub.add_parser("cut", help="редактор вырезок: порезать фото на слои в браузере")
    ct.add_argument("files", nargs="+", metavar="ФОТО")
    ct.add_argument("--out", default="", metavar="ПАПКА",
                    help="куда положить слои (по умолчанию — кэш сессии)")
    ct.add_argument("--wait", action="store_true",
                    help="держать команду до «Отправить агенту» и напечатать, что вырезано")
    ct.add_argument("--title", default="")
    ct.add_argument("--no-open", action="store_true", help="не открывать браузер")
    ct.add_argument("--network", action="store_true")
    ct.add_argument("--public", action="store_true")
    ct.add_argument("--port", type=int, default=0)
    ct.add_argument("--timeout", type=int, default=0, metavar="МИН")
    ct.set_defaults(func=cmd_cut)

    cs = sub.add_parser("_cutserve")
    cs.add_argument("id")
    cs.add_argument("--port", type=int, default=0)
    cs.add_argument("--no-open", action="store_true")
    cs.add_argument("--network", action="store_true")
    cs.add_argument("--public", action="store_true")
    cs.set_defaults(func=cmd_cutserve)

    cg = sub.add_parser("cut-get", help="собрать вырезки: PNG слоёв + layers.json")
    cg.add_argument("id", nargs="?", default="latest")
    cg.add_argument("--json", action="store_true", help="выдать cut.json сессии как есть")
    cg.add_argument("--close", action="store_true",
                    help="забрав вырезки, погасить сервис — вкладка закроется сама")
    cg.set_defaults(func=cmd_cut_get)

    cl2 = sub.add_parser("cuts", help="список сессий вырезок")
    cl2.add_argument("--limit", type=int, default=20)
    cl2.set_defaults(func=cmd_cuts)

    return p


def main(argv=None) -> int:
    # агент запускает --wait фоном, stdout — не терминал: без построчного
    # сброса ссылка застряла бы в буфере до самого конца команды
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except (AttributeError, ValueError):
        pass
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "func", None):
        parser.print_help()
        return 0
    try:
        return args.func(args) or 0
    except (FileNotFoundError, ValueError, media.MediaError) as exc:
        die(str(exc))
    except BrokenPipeError:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
