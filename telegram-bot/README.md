# parszone Telegram bot

Интерактивный бот для личных сообщений: поиск предметов, топ выгодных лотов и подписки на изменение цены. Реализация — отдельный Cloudflare Worker с Telegram webhook и Durable Object для подписок.

## Команды

- `/start`, `/help` — справка.
- `/deals [N]` — топ выгодных лотов за последние 24 часа (по умолчанию 5, максимум 10).
- `/search <название или ID>` — поиск до 5 предметов.
- `/subscribe <название или ID>` — подписка на изменения цены/сигнала.
- `/unsubscribe <название или ID>` — удалить одну подписку.
- `/unsubscribe all` — удалить все подписки.
- `/subscriptions` — список подписок и текущих минимальных цен.
- `/status` — время данных, количество предметов и подписок.

Бот намеренно игнорирует групповые и канальные обновления: он рассчитан на приватный чат. Подписка не присылает сообщение сразу после добавления; уведомление уходит при изменении отпечаток цены/сигнала. Повторные уведомления ограничены одним разом в 15 минут на подписку. Alarm проверяет данные примерно каждые 5 минут, но Cloudflare может задерживать выполнение.

## Secrets и переменные

Не коммитьте и не присылайте в чат значения секретов.

В GitHub repository secrets должны быть:

- `TELEGRAM_BOT_TOKEN` — токен от @BotFather;
- `TELEGRAM_WEBHOOK_SECRET` — случайная строка для проверки `X-Telegram-Bot-Api-Secret-Token`;
- существующие `CLOUDFLARE_API_TOKEN` и `CLOUDFLARE_ACCOUNT_ID` для деплоя.

В `wrangler.toml` уже указаны публичные адреса данных и страницы аукциона, а также интервалы alarm/cooldown. Их можно изменить без добавления секретов в репозиторий.

## Деплой

1. Создайте бота через @BotFather командой `/newbot` и получите токен.
2. Добавьте `TELEGRAM_BOT_TOKEN` и `TELEGRAM_WEBHOOK_SECRET` в GitHub → Settings → Secrets and variables → Actions.
3. Запушьте код и вручную запустите workflow **Deploy Telegram bot → Run workflow**.
4. После первого деплоя узнайте адрес Worker в Cloudflare dashboard. Полный webhook address будет примерно таким:
   `https://parszone-telegram-bot.<account-subdomain>.workers.dev/telegram`.
5. Можно задать repository variable `TELEGRAM_WEBHOOK_URL` с этим полным адресом и запустить workflow повторно —workflow автоматически вызовет Telegram `setWebhook`. Либо вызовите его вручную из окружения с токеном:

   ```bash
   curl -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -H 'Content-Type: application/json' \
     --data "{\"url\":\"$TELEGRAM_WEBHOOK_URL\",\"secret_token\":\"$TELEGRAM_WEBHOOK_SECRET\"}"
   ```

6. Откройте бота в Telegram и отправьте `/start`.

Workflow не печатает токен и не записывает его в логи. secret token webhook проверяется на каждый POST к `/telegram`.

## Локальная проверка

```bash
cd telegram-bot
npm test
npx --yes wrangler@4.177.0 deploy --dry-run
```

Тесты покрывают разбор команд, поиск, fingerprint и cooldown. Реальная отправка в Telegram и деплой в Cloudflare требуют секретов и выполняются только после настройки.

## Важное про старые уведомления

В `collect.py` уже есть отдельная отправка новых сигналов через `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` из GitHub Actions. Если одновременно включить этот старый push и подписки нового бота, пользователь может получать дубли. Для работы только нового бота старый `TELEGRAM_CHAT_ID` можно не задавать или отключить старый `_notify_telegram` после согласования.
