#!/usr/bin/env python3
"""Генератор data/ttk.json из официальной БД EXBO-Studio/stalzone-database.

Что собираем:
  weapons  — оружие с кривой спада урона, RPM, магазином, перезарядкой,
             множителями головы/конечностей и уровнями заточки +1..+15
             (варианты в _variants/{id}/{level}.json — это уровни заточки).
  bullets  — патроны: бронебойность (%), статус-эффекты, калибр из имени.
  armors   — броня с пулетойкостью (ПУ).

Кэш БД: 24 часа (как у catalog.json в collect.py).
Запуск: python3 gen_ttk.py   →  data/ttk.json
"""

import glob
import json
import os
import re
import subprocess
import tempfile
import time

REPO = "https://github.com/EXBO-Studio/stalzone-database.git"
HERE = os.path.dirname(os.path.abspath(__file__))
# база весит ~140 МБ, поэтому по умолчанию качаем во временную папку, а не в проект
DB = os.environ.get("SZDB_PATH") or os.path.join(tempfile.gettempdir(), "szdb", "db")
TTL = 24 * 3600


def ensure_db():
    if os.path.isdir(os.path.join(DB, "ru/items")):
        if time.time() - os.path.getmtime(os.path.join(DB, "ru")) < TTL:
            return
        subprocess.run(["git", "-C", DB, "pull", "--depth", "1"],
                       check=False, capture_output=True)
        return
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    subprocess.run(["git", "clone", "--filter=blob:none", "--sparse",
                    "--depth", "1", REPO, DB], check=True, capture_output=True)
    subprocess.run(["git", "-C", DB, "sparse-checkout", "set", "ru/items"],
                   check=True, capture_output=True)


def parse(d):
    """→ (key-values, numerics, falloff)"""
    kv, num, fal = {}, {}, None

    def walk(o):
        nonlocal fal
        if isinstance(o, dict):
            t = o.get("type")
            if t == "key-value":
                k = o.get("key", {}).get("lines", {}).get("ru")
                v = o.get("value")
                if isinstance(v, dict):
                    v = v.get("lines", {}).get("ru") or v.get("text")
                if k and k not in kv:
                    kv[k] = v
            elif t == "numeric":
                nm = o.get("name", {}).get("lines", {}).get("ru")
                if nm and nm not in num:
                    num[nm] = o.get("value")
            elif t == "damage":
                fal = {k: o.get(k) for k in
                       ("startDamage", "damageDecreaseStart", "endDamage",
                        "damageDecreaseEnd", "maxDistance")}
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)

    walk(d)
    return kv, num, fal


def ru_name(d):
    n = d.get("name", {})
    if n.get("type") == "translation":
        return n.get("lines", {}).get("ru")
    return None


# ── калибр из имени патрона → тип боеприпасов оружия ─────────────
SPECIAL = [
    ("аккумулятор для винтов", "Аккумулятор"),
    ("горючей смесью", "Горючая смесь"),
    ("крупнокалиберный", "Крупный калибр"),
    ("сумка", None),          # упаковки пропускаем
    ("баррикада", None),
    ("снотворным", None),
    ("морозный выстрел", None),
]


def caliber(name: str, types: set):
    """Имя патрона → тип боеприпасов оружия (сверяемся с типами из оружия)."""
    low = name.lower()
    for pat, typ in SPECIAL:
        if pat in low:
            return typ if typ in types else (typ if typ is None else _match(typ, types))
    m = re.search(r"(\d+x\d+)", low)
    if m:
        return _match(m.group(1), types)
    m = re.search(r"(\d+[.,]?\d*)\s*мм", low)
    if m:
        return _match(m.group(1).replace(",", "."), types)
    m = re.search(r"(\d+)\s*калибр", low)
    if m:
        return _match(f"{m.group(1)} калибр", types)
    return None


def _match(cand: str, types: set):
    """'9' → '9 мм', '12.7 мм' → '12.7' — сверка с реальными типами оружия."""
    if cand in types:
        return cand
    if f"{cand} мм" in types:
        return f"{cand} мм"
    if cand.endswith(" мм") and cand[:-3] in types:
        return cand[:-3]
    return cand


def main():
    ensure_db()
    weapons, seen_w = [], set()

    # ── оружие ────────────────────────────────────────────────────
    for f in sorted(glob.glob(os.path.join(DB, "ru/items/weapon/*/*.json"))):
        if "_variants" in f:
            continue
        d = json.load(open(f, encoding="utf-8"))
        kv, num, fal = parse(d)
        if not fal or not num.get("Скорострельность"):
            continue                      # melee, heavy, прочее без кривой
        name = ru_name(d)
        ammo_t = kv.get("Тип боеприпасов")
        if not name or not ammo_t:
            continue
        if name in seen_w:
            continue
        seen_w.add(name)
        wid = d["id"]
        sub = d["category"].split("/")[-1]

        # заточка: +0 база, +1..+15 из _variants/{id}/{n}.json
        lvls = [[fal["startDamage"], fal["endDamage"]]]
        vdir = os.path.join(os.path.dirname(f), "_variants", wid)
        for lvl in range(1, 16):
            vf = os.path.join(vdir, f"{lvl}.json")
            if os.path.exists(vf):
                _, _, vfal = parse(json.load(open(vf, encoding="utf-8")))
                if vfal:
                    lvls.append([vfal["startDamage"], vfal["endDamage"]])
                    continue
            lvls.append(lvls[-1])

        weapons.append({
            "id": wid,
            "name": name,
            "cls": kv.get("Класс", sub),
            "sub": sub,
            "ammo": ammo_t,
            "rpm": num["Скорострельность"],
            "mag": num.get("Объем магазина") or 0,
            "reload": num.get("Перезарядка") or 0,
            "head": num.get("Множ. урона в голову") or 1.0,
            "limb": num.get("Множ. урона по конечностям") or 1.0,
            "pen": num.get("Бронебойность") or 0,
            "falloff": [fal["damageDecreaseStart"], fal["damageDecreaseEnd"],
                        fal["maxDistance"]],
            "lvls": lvls,
        })

    # ── патроны ───────────────────────────────────────────────────
    types = {w["ammo"] for w in weapons}
    bullets, seen_b = [], set()
    for f in sorted(glob.glob(os.path.join(DB, "ru/items/bullet/*.json"))):
        d = json.load(open(f, encoding="utf-8"))
        name = ru_name(d)
        if not name or name in seen_b:
            continue
        typ = caliber(name, types)
        if not typ:
            continue
        _, num, _ = parse(d)
        if not num or (len(num) <= 2 and "Бронебойность" not in num):
            continue                      # пустышка/контейнер
        seen_b.add(name)
        eff = {k: round(v, 2) for k, v in num.items()
               if k not in ("Вес", "Прочность", "Макс. прочность") and v}
        bullets.append({
            "name": name,
            "type": typ,
            "pen": num.get("Бронебойность") or 0,
            "eff": eff,
        })

    # ── броня ─────────────────────────────────────────────────────
    armors = []
    for f in sorted(glob.glob(os.path.join(DB, "ru/items/armor/*/*.json"))):
        if "_variants" in f:
            continue
        d = json.load(open(f, encoding="utf-8"))
        name = ru_name(d)
        kv, num, _ = parse(d)
        pu = num.get("Пулестойкость")
        if not name or not pu or pu <= 0:
            continue
        armors.append({
            "name": name,
            "cls": kv.get("Класс", ""),
            "pu": pu,
        })
    armors.sort(key=lambda a: -a["pu"])

    out = {
        "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "weapons": weapons,
        "bullets": bullets,
        "armors": armors,
    }
    path = os.path.join(HERE, "data", "ttk.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"оружия: {len(weapons)}, патронов: {len(bullets)}, "
          f"брони: {len(armors)} → {path} "
          f"({os.path.getsize(path)//1024} КБ)")
    print("типы патронов:", sorted({b['type'] for b in bullets}))


if __name__ == "__main__":
    main()
