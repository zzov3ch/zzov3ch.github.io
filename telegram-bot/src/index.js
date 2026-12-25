import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_ALARM_MS,
  DEFAULT_COOLDOWN_MS,
  parseCommand,
  formatMoney,
  formatDate,
  findItem,
  fingerprint,
  shouldNotify,
  helpText,
  dealMessage,
  searchMessage,
  subscriptionMessage,
  notificationMessage,
} from "./logic.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

const objectId = env => env.BOT.idFromName("main");
const alarmDelay = env => Number(env.ALARM_MS) || DEFAULT_ALARM_MS;
const cooldown = env => Number(env.NOTIFY_COOLDOWN_MS) || DEFAULT_COOLDOWN_MS;

async function loadJson(env, filename) {
  const base = (env.DATA_BASE_URL || "https://zzov3ch.github.io/data").replace(/\/$/, "");
  const response = await fetch(`${base}/${filename}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`${filename}: HTTP ${response.status}`);
  return response.json();
}

async function telegramApi(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error(`Telegram ${method}: ${data.description || response.status}`);
  return data.result;
}

async function sendTelegram(env, chatId, text) {
  return telegramApi(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  });
}

async function webhook(request, env) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const expected = env.TELEGRAM_WEBHOOK_SECRET;
  const received = request.headers.get("x-telegram-bot-api-secret-token");
  if (!expected || received !== expected) return json({ error: "unauthorized" }, 401);
  const body = await request.text();
  const stub = env.BOT.get(objectId(env));
  return stub.fetch(new Request("https://bot.local/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }));
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/telegram") return webhook(request, env);
    if (path === "/health") return json({ ok: true, service: "parszone telegram bot" });
    if (path === "/") return json({ service: "parszone telegram bot", endpoints: ["/telegram", "/health"] });
    return json({ error: "not found" }, 404);
  },

  async scheduled(_controller, env) {
    // Cron is only a watchdog; the Durable Object alarm does the actual work.
    await env.BOT.get(objectId(env)).fetch(new Request("https://bot.local/start"));
  },
};

export class TelegramBot extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
    this.cache = { auction: null, deals: null };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/start") {
      await this.ensureAlarm();
      return json({ ok: true });
    }
    if (path === "/update") {
      let update;
      try { update = await request.json(); }
      catch { return json({ error: "invalid json" }, 400); }
      return json(await this.handleUpdate(update));
    }
    if (path === "/check") {
      await this.checkSubscriptions();
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  }

  async ensureAlarm() {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm <= Date.now()) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async getState() {
    if (!this.state) {
      const saved = await this.ctx.storage.get("state");
      this.state = saved && typeof saved === "object" ? saved : { chats: {} };
    }
    if (!this.state.chats) this.state.chats = {};
    return this.state;
  }

  async saveState() {
    await this.ctx.storage.put("state", this.state);
  }

  async getAuction(force = false) {
    const now = Date.now();
    if (!force && this.cache.auction && now - this.cache.auction.at < 60_000) return this.cache.auction;
    try {
      const data = await loadJson(this.env, "auction.json");
      const value = { items: Array.isArray(data.items) ? data.items : [], updated: data.updated || null, at: now };
      this.cache.auction = value;
      return value;
    } catch (error) {
      // Keep serving the last good snapshot if Pages is temporarily unavailable.
      if (this.cache.auction) return this.cache.auction;
      throw error;
    }
  }

  async getDeals() {
    const now = Date.now();
    if (this.cache.deals && now - this.cache.deals.at < 60_000) return this.cache.deals;
    try {
      const data = await loadJson(this.env, "deals.json");
      const value = { items: Array.isArray(data.deals) ? data.deals : [], updated: data.updated || null, at: now };
      this.cache.deals = value;
      return value;
    } catch (error) {
      if (this.cache.deals) return this.cache.deals;
      throw error;
    }
  }

  async handleUpdate(update) {
    const message = update?.message || update?.edited_message;
    // This bot intentionally supports private chats only.
    if (!message || message.chat?.type !== "private" || typeof message.text !== "string") return { ok: true, ignored: true };
    const chatId = String(message.chat.id);
    await this.ensureAlarm();
    const { command, args } = parseCommand(message.text);
    try {
      let reply;
      if (command === "start" || command === "help" || !command) reply = helpText();
      else if (command === "deals") {
        const data = await this.getDeals();
        reply = dealMessage(data.items, Number.parseInt(args, 10) || 5);
      } else if (command === "search") {
        if (!args) reply = "Укажите название или ID: /search Реагенты";
        else reply = searchMessage((await this.getAuction()).items, args);
      } else if (command === "subscribe") {
        if (!args) reply = "Укажите предмет: /subscribe Реагенты или /subscribe y7po";
        else reply = await this.subscribe(chatId, args);
      } else if (command === "unsubscribe") {
        if (!args) reply = "Укажите предмет или all: /unsubscribe y7po";
        else reply = await this.unsubscribe(chatId, args);
      } else if (command === "subscriptions") reply = await this.listForChat(chatId);
      else if (command === "status") reply = await this.status();
      else reply = "Неизвестная команда. Отправьте /help";
      if (reply) await sendTelegram(this.env, chatId, reply);
      return { ok: true };
    } catch (error) {
      console.error("telegram command failed", error);
      try { await sendTelegram(this.env, chatId, "Не удалось выполнить команду. Попробуйте позже или отправьте /status."); }
      catch (sendError) { console.error("telegram error reply failed", sendError); }
      return { ok: true, error: "command_failed" };
    }
  }

  async subscribe(chatId, query) {
    const item = findItem((await this.getAuction()).items, query);
    if (!item?.id) return `Не нашёл предмет «${query}». Сначала используйте /search ${query}`;
    const state = await this.getState();
    const chat = state.chats[chatId] ||= { subscriptions: {} };
    if (!chat.subscriptions) chat.subscriptions = {};
    if (chat.subscriptions[item.id]) {
      chat.subscriptions[item.id].name = item.name;
      await this.saveState();
      return `Вы уже подписаны на ${item.name} (${item.id}). Используйте /subscriptions`;
    }
    chat.subscriptions[item.id] = {
      id: item.id,
      name: item.name,
      lastFingerprint: fingerprint(item),
      lastNotifiedAt: 0,
      createdAt: new Date().toISOString(),
    };
    await this.saveState();
    return subscriptionMessage(item);
  }

  async unsubscribe(chatId, query) {
    const state = await this.getState();
    const chat = state.chats[chatId];
    const subscriptions = chat?.subscriptions || {};
    if (!Object.keys(subscriptions).length) return "У вас пока нет подписок.";
    if (query.toLowerCase() === "all") {
      chat.subscriptions = {};
      await this.saveState();
      return "Все подписки удалены.";
    }
    const q = query.toLocaleLowerCase("ru");
    let entry = Object.entries(subscriptions).find(([id, sub]) => id.toLowerCase() === q || sub.name.toLocaleLowerCase("ru") === q);
    if (!entry) {
      const matches = Object.entries(subscriptions).filter(([, sub]) => sub.name.toLocaleLowerCase("ru").includes(q));
      if (matches.length === 1) entry = matches[0];
    }
    if (!entry) return `Подписка «${query}» не найдена. Отправьте /subscriptions`;
    const [id, sub] = entry;
    delete subscriptions[id];
    await this.saveState();
    return `Подписка удалена: ${sub.name} (${id})`;
  }

  async listForChat(chatId) {
    const state = await this.getState();
    const subscriptions = Object.values(state.chats[chatId]?.subscriptions || {});
    if (!subscriptions.length) return "У вас пока нет подписок. Добавьте /subscribe <название или ID>.";
    const { items } = await this.getAuction();
    const byId = new Map(items.map(item => [item.id, item]));
    const rows = subscriptions.slice(0, 20).map(sub => {
      const item = byId.get(sub.id);
      return `${sub.name} (${sub.id})\nМин. цена: ${item ? `${formatMoney(item.min_unit)}${item.min_unit == null ? "" : "/шт"}` : "данные недоступны"}`;
    });
    return `📌 Ваши подписки${subscriptions.length > 20 ? " (показаны первые 20)" : ""}:\n\n${rows.join("\n\n")}`;
  }

  async status() {
    const state = await this.getState();
    const { items, updated } = await this.getAuction();
    const count = Object.values(state.chats).reduce((sum, chat) => sum + Object.keys(chat.subscriptions || {}).length, 0);
    const alarm = await this.ctx.storage.getAlarm();
    return `📊 Статус бота\nДанные: ${formatDate(updated)}\nПредметов: ${items.length}\nПодписок: ${count}\nAlarm: ${alarm ? formatDate(new Date(alarm).toISOString()) : "не назначен"}`;
  }

  async checkSubscriptions() {
    const state = await this.getState();
    const chats = Object.entries(state.chats || {});
    if (!chats.some(([, chat]) => Object.keys(chat.subscriptions || {}).length)) return;
    let auction;
    try { auction = await this.getAuction(true); }
    catch (error) { console.error("subscription data load failed", error); return; }
    const byId = new Map(auction.items.map(item => [item.id, item]));
    let changed = false;
    for (const [chatId, chat] of chats) {
      for (const subscription of Object.values(chat.subscriptions || {})) {
        const item = byId.get(subscription.id);
        if (!item) continue;
        const fp = fingerprint(item);
        if (subscription.lastFingerprint == null) {
          subscription.lastFingerprint = fp;
          changed = true;
          continue;
        }
        if (!shouldNotify(subscription, item, Date.now(), cooldown(this.env))) continue;
        try {
          await sendTelegram(this.env, chatId, notificationMessage(item, this.env.AUCTION_PAGE_URL));
          subscription.lastFingerprint = fp;
          subscription.lastNotifiedAt = Date.now();
          changed = true;
        } catch (error) {
          // Leave the fingerprint unchanged so the next alarm retries.
          console.error("subscription notification failed", error);
        }
      }
    }
    if (changed) await this.saveState();
  }

  async alarm() {
    try { await this.checkSubscriptions(); }
    catch (error) { console.error("subscription alarm failed", error); }
    finally { await this.ctx.storage.setAlarm(Date.now() + alarmDelay(this.env)); }
  }
}
