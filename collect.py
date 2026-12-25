#!/usr/bin/env python3
"""parszone: сбор данных аукциона STALZONE через официальный API EXBO.

Каталог предметов берётся из официальной базы EXBO-Studio/stalzone-database
(лицензия Apache 2.0): артефакты + предметы-ключички (батареи, катализаторы,
реагенты, протоартефакты). Опрашиваются активные лоты и история продаж.
Результат — data/auction.json, его отдаёт статический сайт.
"""
import calendar
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

CID = os.environ.get("STALZONE_CLIENT_ID", "")
CSEC = os.environ.get("STALZONE_CLIENT_SECRET", "")
REGION = os.environ.get("SZ_REGION", "RU")
BASE = "https://eapi.stalzone.com"
DB_DIR = "stalzone-db"
OUT_PATH = "data/auction.json"
PACE = float(os.environ.get("SZ_PACE", "0.5"))  # пауза между стартами запросов (проверено: 0.25–0.5с без 429)
WORKERS = int(os.environ.get("SZ_WORKERS", "12"))
THR = float(os.environ.get("DEAL_THRESHOLD", "0.10"))  # сигнал: мин. цена ниже рынка на 10%+
MAX_ITEMS = int(os.environ.get("MAX_ITEMS", "0"))
KEYWORDS = ("батаре", "катализ", "реагент", "прото")


_LAST_START = 0.0
_THROTTLE_LOCK = threading.Lock()


def _throttle():
    """Не чаще одного запроса в PACE сек — общий счётчик для всех потоков."""
    global _LAST_START
    with _THROTTLE_LOCK:
        gap = PACE - (time.time() - _LAST_START)
        if gap > 0:
            time.sleep(gap)
        _LAST_START = time.time()


def api_get(path, tries=4):
    """GET с уважением к rate limit: 429 → ждём Retry-After."""
    url = BASE + path
    for _ in range(tries):
        _throttle()
        req = urllib.request.Request(
            url,
            headers={"Client-Id": CID, "Client-Secret": CSEC, "User-Agent": "parszone/1.0"},
        )
        try:
            with urllib.request.urlopen(req, timeout=40) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                wait = int(exc.headers.get("Retry-After") or 15)
                print(f"  429, жду {wait}с", flush=True)
                time.sleep(wait)
                continue
            if exc.code >= 500:
                time.sleep(6)
                continue
            print(f"  HTTP {exc.code} {path}", file=sys.stderr, flush=True)
            return None
        except Exception as exc:  # noqa: BLE001
            print(f"  ошибка сети: {exc}", file=sys.stderr, flush=True)
            time.sleep(6)
    return None


def ensure_catalog():
    """Каталог из официальной базы (Apache 2.0) с суточным кэшем."""
    cache = os.path.join("data", "catalog.json")
    if os.path.exists(cache):
        try:
            with open(cache, encoding="utf-8") as fh:
                saved = json.load(fh)
            if time.time() - saved.get("built", 0) < 86400:
                return saved["items"]
        except Exception:  # noqa: BLE001
            pass
    return _build_catalog(cache)


def _build_catalog(cache):
    """Клонирует официальную базу (только ru/items, без иконок) и собирает список."""
    if not os.path.isdir(os.path.join(DB_DIR, "ru", "items")):
        subprocess.run(
            ["git", "clone", "--depth", "1", "--filter=blob:none", "--sparse",
             "https://github.com/EXBO-Studio/stalzone-database.git", DB_DIR],
            check=True,
        )
        subprocess.run(
            ["git", "-C", DB_DIR, "sparse-checkout", "set", "ru/items"], check=True
        )
    items, seen = [], set()
    for root, dirs, files in os.walk(os.path.join(DB_DIR, "ru", "items")):
        dirs[:] = [d for d in dirs if d != "_variants"]
        for fname in files:
            if not fname.endswith(".json"):
                continue
            try:
                with open(os.path.join(root, fname), encoding="utf-8") as fh:
                    data = json.load(fh)
            except Exception:  # noqa: BLE001
                continue
            name = (data.get("name") or {}).get("lines", {}).get("ru") or ""
            cat = data.get("category") or ""
            iid = data.get("id") or fname[:-5]
            low = name.lower()
            keep = cat.startswith("artefact") or any(k in low for k in KEYWORDS)
            if keep and name and iid not in seen:
                seen.add(iid)
                items.append({"id": iid, "name": name, "cat": cat.split("/")[0]})
    items.sort(key=lambda x: x["id"])
    os.makedirs("data", exist_ok=True)
    with open(cache, "w", encoding="utf-8") as fh:
        json.dump({"built": time.time(), "items": items}, fh, ensure_ascii=False)
    return items


def parse_time(value):
    if not value:
        return None
    try:
        return calendar.timegm(time.strptime(value, "%Y-%m-%dT%H:%M:%SZ"))
    except ValueError:
        return None


def collect_item(item):
    # Без параметров API отдаёт только 20 лотов в своём порядке, и минимум может
    # не попасть в выборку — берём 200 самых дешёвых по выкупу. CDN EXBO (~1 мин)
    # не различает параметры, поэтому изредка придёт кэш на 20 лотов; total верный.
    lots_resp = api_get(f"/{REGION}/auction/{item['id']}/lots?limit=200&sort=buyout_price&order=asc")
    hist_resp = api_get(f"/{REGION}/auction/{item['id']}/history?limit=30")
    if lots_resp is None and hist_resp is None:
        return None
    lots = (lots_resp or {}).get("lots") or []
    prices = (hist_resp or {}).get("prices") or []

    min_unit, min_lot, lot_units = None, None, []
    for lot in lots:
        buyout = lot.get("buyoutPrice") or 0
        amount = lot.get("amount") or 1
        if buyout > 0:
            unit = buyout / amount
            lot_units.append(unit)
            if min_unit is None or unit < min_unit:
                min_unit = unit
                min_lot = {"b": buyout, "a": amount, "s": lot.get("startTime")}

    now = time.time()
    history, sales24, sum24, hist_units = [], 0, 0.0, []
    last_unit = last_time = None
    for row in prices:
        amount = row.get("amount") or 1
        unit = (row.get("price") or 0) / amount
        ts = parse_time(row.get("time"))
        if last_unit is None and ts:
            last_unit, last_time = unit, row.get("time")
        if ts and now - ts <= 86400:
            sales24 += 1
            sum24 += unit
        if ts:
            history.append({"u": round(unit), "t": row.get("time")})
            hist_units.append(unit)

    # Рыночный ориентир: 25-й процентиль последних продаж («дешёвая четверть»).
    # Медиана не годится: у артефактов цена разъезжается из-за скрытых свойств
    # (заряд, потенциал), которые API не отдаёт.
    baseline = None
    src = hist_units if len(hist_units) >= 5 else (lot_units if len(lot_units) >= 3 else [])
    if src:
        s = sorted(src)
        baseline = s[len(s) // 4]
    deal, fp = None, None
    if baseline and min_unit and min_unit < baseline * (1 - THR):
        fp = hashlib.sha1(
            f"{item['id']}|{min_lot['b']}|{min_lot['a']}|{min_lot.get('s')}".encode()
        ).hexdigest()[:16]
        deal = {"baseline": round(baseline),
                "discount": round((1 - min_unit / baseline) * 100, 1)}

    return {
        "id": item["id"],
        "name": item["name"],
        "cat": item["cat"],
        "lots": int((lots_resp or {}).get("total") or len(lots)),
        "min_unit": round(min_unit) if min_unit else None,
        "last_unit": round(last_unit) if last_unit else None,
        "last_time": last_time,
        "sales24": sales24,
        "avg24": round(sum24 / sales24) if sales24 else None,
        "history": history,
        "deal": deal,
        "fp": fp,
    }


def _merge_deals(rows):
    """Сигналы «ниже рынка»: складываем в data/deals.json, новые отделяем."""
    path = os.path.join("data", "deals.json")
    old = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as fh:
                old = {d["fp"]: d for d in json.load(fh).get("deals", [])}
        except Exception:  # noqa: BLE001
            old = {}
    iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    fresh = []
    for row in rows:
        if not row.get("deal") or not row.get("fp"):
            continue
        rec = old.get(row["fp"])
        if rec:
            rec["last_seen"] = iso
            rec["runs"] = rec.get("runs", 1) + 1
        else:
            rec = {"fp": row["fp"], "id": row["id"], "name": row["name"],
                   "price": row["min_unit"], "baseline": row["deal"]["baseline"],
                   "discount": row["deal"]["discount"],
                   "first_seen": iso, "last_seen": iso, "runs": 1}
            old[row["fp"]] = rec
            fresh.append(rec)
    # чистим сигналы старше 72 часов
    now = time.time()
    old = {fp: r for fp, r in old.items()
           if now - (parse_time(r.get("last_seen")) or 0) <= 259200}
    deals = sorted(old.values(), key=lambda r: -r["discount"])
    os.makedirs("data", exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"updated": iso, "threshold": THR, "count": len(deals),
                   "deals": deals}, fh, ensure_ascii=False)
    return {"count": len(deals), "fresh": fresh}


def _notify_telegram(fresh):
    """Push в Telegram — работает только если заданы секреты бота."""
    tok = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    chat = os.environ.get("TELEGRAM_CHAT_ID", "")
    if not tok or not chat or not fresh:
        return
    for rec in fresh:
        text = (f"🔻 Сигнал: {rec['name']}\n"
                f"Цена {rec['price']} ₽ вместо ~{rec['baseline']} ₽ "
                f"(−{rec['discount']:.0f}%)\n"
                f"Пока не продали — заходи в игру!")
        body = json.dumps({"chat_id": chat, "text": text}).encode()
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{tok}/sendMessage", data=body,
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                resp.read()
            print(f"  телеграм: «{rec['name']}» отправлен", flush=True)
        except Exception as exc:  # noqa: BLE001
            print(f"  телеграм ошибка: {exc}", file=sys.stderr, flush=True)
        time.sleep(0.4)


def main():
    if not CID or not CSEC:
        print("Не заданы STALZONE_CLIENT_ID / STALZONE_CLIENT_SECRET", file=sys.stderr)
        sys.exit(1)
    items = ensure_catalog()
    if MAX_ITEMS:
        items = items[:MAX_ITEMS]
    print(f"Предметов к опросу: {len(items)} (регион {REGION}), потоков: {WORKERS}, пауза {PACE}с", flush=True)
    out = []
    done = 0
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        futures = [pool.submit(collect_item, it) for it in items]
        for fut in as_completed(futures):
            done += 1
            try:
                row = fut.result()
            except Exception as exc:  # noqa: BLE001
                print(f"  ошибка потока: {exc}", file=sys.stderr, flush=True)
                row = None
            if row:
                out.append(row)
            if done % 10 == 0:
                print(f"  ...{done}/{len(items)}", flush=True)
    out.sort(key=lambda r: r["min_unit"] if r["min_unit"] is not None else 1 << 62)
    deals = _merge_deals(out)
    payload = {"updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
               "region": REGION, "count": len(out), "items": out}
    os.makedirs("data", exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False)
    _notify_telegram(deals["fresh"])
    print(f"Готово: {len(out)} предметов, сигналов: {deals['count']} "
          f"(новых: {len(deals['fresh'])}) → {OUT_PATH}", flush=True)


if __name__ == "__main__":
    main()
