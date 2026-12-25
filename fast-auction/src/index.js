import { DurableObject } from "cloudflare:workers";
import { CATALOG } from "./catalog.js";
import { ALARM_MS, PACE_MS, RELOAD_EVERY, FAST_IDS } from "./config.js";

const API = "https://eapi.stalzone.com";
const FAST = new Set(FAST_IDS);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = () => new Date().toISOString();
const REQUEST_TIMEOUT_MS = 25_000;
let lastRequestAt = 0;
let throttleQueue = Promise.resolve();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

// Последовательная очередь стартов сохраняет паузу PACE_MS,
// но сами ответы EXBO теперь можно получать параллельно.
async function throttle() {
  const run = throttleQueue.then(async () => {
    const wait = PACE_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  });
  throttleQueue = run.catch(() => {});
  return run;
}

async function apiGet(env, path) {
  if (!env.STALZONE_CLIENT_ID || !env.STALZONE_CLIENT_SECRET) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await throttle();
    try {
      const res = await fetch(API + path, {
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          "Client-Id": env.STALZONE_CLIENT_ID,
          "Client-Secret": env.STALZONE_CLIENT_SECRET,
          "User-Agent": "parszone/1.0",
        },
      });
      if (res.status === 429) {
        const seconds = Math.max(1, Number(res.headers.get("Retry-After")) || 15);
        await sleep(seconds * 1000);
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch (error) {
      console.error("EXBO request failed", error);
      await sleep(2000);
    }
  }
  return null;
}

function emptyBase() {
  return {
    updated: iso(),
    sourceUpdated: null,
    items: CATALOG.map((item) => ({
      ...item,
      lots: 0,
      min_unit: null,
    })),
  };
}

// В storage храним только компактный fast-state, а не полный auction.json.
// Полный снимок живёт в памяти объекта и периодически перечитывается с Pages.
function assemble(base, state) {
  const fast = state?.items || {};
  const items = (base.items || []).map((item) => {
    const update = fast[item.id];
    return update
      ? { ...item, ...update, fast: true }
      : { ...item, fast: FAST.has(item.id) };
  });
  return {
    ...base,
    items,
    count: items.length,
    updated: state?.updated || base.updated,
    sourceUpdated: base.updated,
    mode: "fast-20",
    tick: state?.tick || 0,
    lastError: state?.lastError || null,
  };
}

export default {
  async fetch(request, env) {
    const id = env.AUCTION.idFromName("main");
    return env.AUCTION.get(id).fetch(request);
  },

  // Watchdog: alarm сам перезапускается, но этот tick страхует от остановки.
  async scheduled(_controller, env) {
    const id = env.AUCTION.idFromName("main");
    await env.AUCTION.get(id).fetch(new Request("https://parszone.local/start"));
  },
};

export class AuctionStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.base = null;
    this.fastState = null;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;

    if (path === "/start") {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      }
      return json(await this.status());
    }

    if (path === "/status") return json(await this.status());

    if (path === "/auction.json") {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      }
      const base = await this.ensureBase();
      const state = await this.getFastState();
      return json(assemble(base, state));
    }

    if (path === "/") {
      return json({ service: "parszone fast auction", endpoints: ["/auction.json", "/status"] });
    }
    return json({ error: "not found" }, 404);
  }

  async ensureBase() {
    if (this.base) return this.base;
    const fallback = await this.loadFallback();
    this.base = fallback || emptyBase();
    return this.base;
  }

  async reloadBase() {
    const fallback = await this.loadFallback();
    // При ошибке сети оставляем предыдущий снимок, а не обнуляем данные.
    if (fallback) this.base = fallback;
    else if (!this.base) this.base = emptyBase();
    return this.base;
  }

  async getFastState() {
    if (!this.fastState) {
      this.fastState = (await this.ctx.storage.get("fast")) || { tick: 0, items: {} };
    }
    return this.fastState;
  }

  async status() {
    const state = await this.getFastState();
    return {
      alarm: await this.ctx.storage.getAlarm(),
      tick: state.tick || 0,
      updated: state.updated || null,
      sourceUpdated: this.base?.updated || null,
      count: this.base?.items?.length || CATALOG.length,
      lastError: state.lastError || null,
    };
  }

  async loadFallback() {
    if (!this.env.FALLBACK_URL) return null;
    try {
      const res = await fetch(this.env.FALLBACK_URL, {
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return Array.isArray(data.items) && data.items.length ? data : null;
    } catch (error) {
      console.error("fallback load failed", error);
      return null;
    }
  }

  async refresh() {
    const state = await this.getFastState();
    const tick = (state.tick || 0) + 1;
    state.tick = tick;

    // Полный снимок перечитываем из Pages примерно раз в 5 минут.
    // Это внешний fetch, а не запись полного JSON в SQLite.
    if (tick % RELOAD_EVERY === 0) await this.reloadBase();
    const base = await this.ensureBase();
    if (!state.items) state.items = {};

    // Только лоты: история и сигналы остаются на основном сборщике.
    // Запросы запускаются параллельно, но throttle() держит паузу между стартами.
    const fastIds = FAST_IDS.filter((id) => base.items.some((item) => item.id === id));
    const results = await Promise.allSettled(fastIds.map(async (id) => {
      const data = await apiGet(this.env, `/RU/auction/${id}/lots?limit=200&sort=buyout_price&order=asc`);
      if (!data) return false;
      const lots = Array.isArray(data.lots) ? data.lots : [];
      let minUnit = null;
      for (const lot of lots) {
        const buyout = Number(lot.buyoutPrice) || 0;
        const amount = Number(lot.amount) || 1;
        if (buyout <= 0) continue;
        const unit = buyout / amount;
        if (minUnit === null || unit < minUnit) minUnit = unit;
      }
      const updatedAt = iso();
      state.items[id] = {
        lots: Number(data.total) || lots.length,
        min_unit: minUnit === null ? null : Math.round(minUnit),
        fastUpdated: updatedAt,
      };
      // Не держим общее время обновления до конца всех 20 запросов.
      state.updated = updatedAt;
      return true;
    }));

    const changed = results.filter((result) => result.status === "fulfilled" && result.value).length;
    const failed = results.filter((result) => result.status === "rejected");
    if (failed.length) console.error("Fast auction refresh failed for some items", failed);
    if (changed) {
      state.updated = iso();
      state.lastError = null;
    } else {
      state.lastError = "EXBO не вернул новые лоты; старый снимок сохранён";
    }
    this.fastState = state;
    await this.ctx.storage.put("fast", state);
  }

  async alarm() {
    const started = Date.now();
    try {
      await this.refresh();
    } catch (error) {
      // Не даём одной ошибке EXBO остановить цикл.
      console.error("auction refresh failed", error);
    } finally {
      // Start-to-start не короче ALARM_MS; если работа затянулась, следующая
      // запускается сразу после неё, но никогда параллельно с ней.
      const delay = Math.max(1000, ALARM_MS - (Date.now() - started));
      await this.ctx.storage.setAlarm(Date.now() + delay);
    }
  }
}
