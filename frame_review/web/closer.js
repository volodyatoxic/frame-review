/* Вкладка закрывается сама, когда агент гасит сервис (`review close`,
   `review get --close`, или `--wait` дождался «Отправить агенту»).

   Сервер отвечает на /api/ping флагом closing; если сервиса уже нет —
   несколько неудачных пингов подряд значат то же самое. window.close()
   браузер разрешает вкладке с одной записью в истории (её и открывает
   `open URL`); если не разрешил — показываем плашку «можно закрыть». */
(function () {
  "use strict";
  const token = new URLSearchParams(location.search).get("t") || "";
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  let fails = 0, done = false;

  function shut(why) {
    if (done) return;
    done = true;
    try { window.close(); } catch (e) { /* не разрешили — покажем плашку */ }
    setTimeout(() => {
      const d = document.createElement("div");
      d.style.cssText = "position:fixed;inset:0;z-index:9999;display:grid;place-items:center;" +
        "background:rgba(11,11,14,.92);backdrop-filter:blur(8px);color:#f2f2f5;" +
        "font:15px/1.5 -apple-system,system-ui,sans-serif;text-align:center";
      d.innerHTML = `<div><div style="font-size:17px;font-weight:600;margin-bottom:6px">${why}</div>` +
        `<div style="color:#8e8e96">Эту вкладку можно закрыть · ⌘W</div></div>`;
      document.body.appendChild(d);
    }, 250);
  }

  async function ping() {
    if (done) return;
    try {
      const r = await fetch("/api/ping?t=" + encodeURIComponent(token), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      fails = 0;
      if (j.closing) return shut("Агент забрал правки и закрыл сервис");
    } catch (e) {
      // по сети (--network/--public) связь может моргнуть — там терпим дольше
      if (++fails >= (local ? 3 : 10)) return shut("Сервис остановлен");
    }
    setTimeout(ping, 1000);
  }
  setTimeout(ping, 1500);
})();
