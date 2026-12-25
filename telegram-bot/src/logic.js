export const DEFAULT_ALARM_MS = 5 * 60 * 1000;
export const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;

export function parseCommand(text) {
  const match = String(text || "").trim().match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return { command: "", args: "" };
  return { command: match[1].toLowerCase(), args: (match[2] || "").trim() };
}

export function formatMoney(value) {
  const number = Number(value);
  if (value == null || !Number.isFinite(number)) return "—";
  return `${Math.round(number).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ")} ₽`;
}

export function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function searchItems(items, query, limit = 5) {
  const q = String(query || "").trim().toLocaleLowerCase("ru");
  if (!q) return [];
  return (items || [])
    .filter(item => String(item.name || "").toLocaleLowerCase("ru").includes(q) || String(item.id || "").toLocaleLowerCase("ru").includes(q))
    .sort((a, b) => {
      const aName = String(a.name || "").toLocaleLowerCase("ru");
      const bName = String(b.name || "").toLocaleLowerCase("ru");
      const aExact = aName === q || String(a.id).toLowerCase() === q ? 0 : 1;
      const bExact = bName === q || String(b.id).toLowerCase() === q ? 0 : 1;
      return aExact - bExact || aName.localeCompare(bName, "ru") || (Number(a.min_unit) || Infinity) - (Number(b.min_unit) || Infinity);
    })
    .slice(0, limit);
}

export function findItem(items, query) {
  const q = String(query || "").trim().toLocaleLowerCase("ru");
  if (!q) return null;
  return (items || []).find(item => String(item.id || "").toLowerCase() === q)
    || (items || []).find(item => String(item.name || "").toLocaleLowerCase("ru") === q)
    || searchItems(items, q, 1)[0]
    || null;
}

// Price/deal fingerprint: history timestamps deliberately do not cause notifications.
export function fingerprint(item) {
  if (!item) return "";
  return [item.fp || "", item.min_unit ?? "", item.last_unit ?? "", item.deal?.baseline ?? "", item.deal?.discount ?? ""].join("|");
}

export function shouldNotify(subscription, item, now, cooldown = DEFAULT_COOLDOWN_MS) {
  if (!subscription || !item || subscription.lastFingerprint == null) return false;
  if (subscription.lastFingerprint === fingerprint(item)) return false;
  return now - (subscription.lastNotifiedAt || 0) >= cooldown;
}

export function helpText() {
  return `🤖 parszone bot

Команды:
/deals [N] — топ выгодных лотов за 24 часа (по умолчанию 5)
/search <название или ID> — найти предмет
/subscribe <название или ID> — подписка на изменение цены
/unsubscribe <название или ID|all> — отменить подписку
/subscriptions — мои подписки
/status — статус данных и подписок

Бот работает только в личных сообщениях. Уведомления о подписках приходят не чаще одного раза в 15 минут.`;
}

export function dealMessage(deals, limit = 5) {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const recent = (deals || []).filter(deal => {
    const time = new Date(deal.last_seen).getTime();
    return Number.isFinite(time) && now - time <= day;
  }).sort((a, b) => Number(b.discount) - Number(a.discount));
  if (!recent.length) return "За последние 24 часа выгодных лотов не найдено.";
  const count = Math.max(1, Math.min(10, Number(limit) || 5));
  const rows = recent.slice(0, count).map((deal, index) =>
    `${index + 1}. ${deal.name} (${deal.id})\n${formatMoney(deal.price)} вместо ~${formatMoney(deal.baseline)} (−${Number(deal.discount).toFixed(1)}%)`
  );
  return `🔻 Топ выгодных лотов за 24 часа\n\n${rows.join("\n\n")}`;
}

export function searchMessage(items, query) {
  const found = searchItems(items, query, 5);
  if (!found.length) return `Ничего не найдено по «${query}». Попробуйте другое название или ID.`;
  return `Найдено:\n\n${found.map(item =>
    `${item.name} (${item.id})\nМин. цена: ${formatMoney(item.min_unit)}${item.min_unit == null ? "" : "/шт"} · лотов: ${item.lots ?? "—"}`
  ).join("\n\n")}`;
}

export function subscriptionMessage(item) {
  return `✅ Подписка добавлена: ${item.name} (${item.id})\nТекущая мин. цена: ${formatMoney(item.min_unit)}${item.min_unit == null ? "" : "/шт"}\nБот сообщит при изменении цены или появлении сигнала. Не чаще раза в 15 минут.`;
}

export function notificationMessage(item, pageUrl) {
  const lines = [
    `🔔 Цена изменилась: ${item.name} (${item.id})`,
    `Мин. цена: ${formatMoney(item.min_unit)}${item.min_unit == null ? "" : "/шт"}`,
  ];
  if (item.last_unit != null) lines.push(`Последняя продажа: ${formatMoney(item.last_unit)} · ${formatDate(item.last_time)}`);
  if (item.deal) lines.push(`Сигнал: −${Number(item.deal.discount).toFixed(1)}% к ${formatMoney(item.deal.baseline)}`);
  if (pageUrl) lines.push(pageUrl);
  return lines.join("\n");
}
