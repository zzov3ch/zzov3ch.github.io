# Быстрый аукцион parszone — каркас Cloudflare Worker

> **Замер 25.12.2026 (важно):** CDN EXBO кэширует ответы лотов меньше минуты и не различает
> параметры запроса. Поэтому чаще раза в минуту свежих цен не бывает ни на каком хостинге —
> «каждые 20 секунд» физически недостижимы. Реалистичная цель — обновлять все 117 предметов
> примерно раз в минуту. Расписание GitHub Actions на практике срабатывает раз в ~50 минут.
> **Ставить Node.js и Wrangler по шагам ниже не нужно:** деплой будет настроен через
> GitHub Actions, когда появится аккаунт Cloudflare.

## Что уже найдено

- Обычный `schedule` в GitHub Actions не может быть чаще 5 минут.
- Бесплатный `cron-job.org` и Cron Triggers Cloudflare — не чаще 1 минуты.
- **Durable Object alarm** в Cloudflare позволяет задать время следующего запуска в миллисекундах и затем перезапустить его из `alarm()`. SQLite-backed Durable Objects и alarms доступны на Workers Free.
- Это не гарантирует идеальные 20 секунд: Cloudflare может задержать alarm при maintenance/failover. EXBO также может вернуть 429.

## Что делает каркас

- Каждые примерно 20 секунд запрашивает **только активные лоты** для 20 приоритетных предметов из `src/config.js`.
- Пауза между запросами к EXBO — 500 мс; при 429 ждёт `Retry-After`.
- Хранит в SQLite Durable Object только компактное состояние 20 быстрых предметов (не полный JSON) и отдаёт собранный ответ на `/auction.json` с `Cache-Control: no-store` и CORS.
- Раз в 15 тиков (~5 минут) перечитывает полный `data/auction.json` с GitHub Pages в память объекта; остальные предметы и история не теряются.
- Cron раз в минуту служит watchdog и перезапускает alarm, если он остановился.

**Важно:** это не обещание обновить все 117 предметов каждые 20 секунд. Полный цикл сейчас требует 234 запроса (лоты + история) и занимает около 3 минут при безопасном темпе. Каркас не меняет истории, сигналы и цены остальных предметов.

## Запуск (0 ₽ в рамках Workers Free)

1. Установи Node.js 22.19+ с nodejs.org, затем Wrangler:
   ```bash
   npm install -g wrangler
   ```
2. Войди в свой Cloudflare аккаунт (бесплатный план, карта не нужна):
   ```bash
   npx wrangler login
   npx wrangler whoami
   ```
3. Перейди в папку и добавь ключи EXBO как секреты Worker, **не в код**:
   ```bash
   cd fast-auction
   npx wrangler secret put STALZONE_CLIENT_ID
   npx wrangler secret put STALZONE_CLIENT_SECRET
   ```
   `STALZONE_CLIENT_ID` — `6316`. `STALZONE_CLIENT_SECRET` — тот же ключ, что лежит
   в GitHub Secrets: GitHub не показывает значения секретов, поэтому нужен исходный
   ключ, который ты вводил при настройке сборщика. Если он не сохранился, выпусти
   новый ключ EXBO и обнови **оба** места: GitHub Secret и Wrangler secret.
4. Задеплой:
   ```bash
   npx wrangler deploy
   ```
5. Открой один раз `/status` и `/auction.json` на выданном Worker адресе. Cron watchdog тоже запустит alarm в течение минуты.
6. Проверь, что `updated` меняется примерно каждые 20 секунд, а у 20 предметов появляется `fastUpdated`.

## Подключение к сайту

После деплоя адрес будет примерно таким:
`https://small-wildflower-e62b.zaharkhandoshka-39d.workers.dev`.

В `auction.html` найди константу:
```js
const AUCTION_API_URL = "data/auction.json";
```
и замени её на:
```js
const AUCTION_API_URL = "https://small-wildflower-e62b.<твой-subdomain>.workers.dev/auction.json";
```
Страница уже умеет проверять источник каждые 20 секунд с `cache: "no-store"`.
Пока Worker не задеплоен, текущий сайт не меняется.

## Что проверено locally

- `node --check` для всех JS-файлов — успешно.
- `wrangler deploy --dry-run` — конфигурация и Durable Object binding принимаются.
- Локальный `wrangler dev`: `/status` и `/auction.json` возвращают 200, в ответе 117 предметов и 20 быстрых; alarm запускается.
- Живой EXBO и реальный деплой Cloudflare не проверялись: ключи и Cloudflare-аккаунт находятся у тебя. Код каркаса уже лежит в репозитории, но **сам Worker ещё не задеплоен**, поэтому сайт пока берёт `data/auction.json` напрямую с Pages.

## Ограничения бесплатного плана

- 20-секундный alarm даёт около 4 320 invocations в сутки; это ниже лимита Workers Free 100 000 requests/day.
- Каждый `setAlarm()` и компактная запись `fast` учитываются как записи; полный JSON в SQLite не записывается. Лимит Workers Free — 100 000 row writes/day.
- Нужно следить за 429 от EXBO и ошибками CPU/записей в Cloudflare dashboard.
- Workers Free может изменить лимиты; перед постоянным использованием проверь актуальные условия Cloudflare.
