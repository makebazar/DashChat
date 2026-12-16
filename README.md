# OmniReach SaaS (WhatsApp + Telegram)

Мультитенантная SaaS-платформа для проверки базы номеров в мессенджерах, каскадных рассылок от рабочих аккаунтов и работы с входящими ответами в едином окне чатов (Unified Inbox).

## Сервисы в `docker-compose.yml`

- **`web`** (`apps/web`, Next.js 15, порт `3000`) — SaaS веб-панель (Чаты, База и Чекер, Каскадные рассылки, Подключение аккаунтов).
- **`api`** (`apps/api`, Fastify + Prisma + BullMQ + Socket.IO, порт `4000`) — ядро SaaS, очереди рассылок и real-time события.
- **`wa-worker`** (`services/wa-worker`, Go + `whatsmeow`) — собственные сессии WhatsApp (QR-код, прокси, чекер `IsOnWhatsApp`, отправка/приём).
- **`tg-worker`** (`services/tg-worker`, Python + `Telethon`) — собственные MTProto-сессии Telegram (телефон + код + 2FA, прокси, чекер `ImportContacts`, отправка/приём).
- **`postgres`** & **`redis`** — БД и шина очередей/событий.

## Деплой в Coolify (пошагово)

1. Загрузите этот репозиторий в GitHub / GitLab.
2. В **Coolify** нажмите **New Resource → Docker Compose** и выберите ваш репозиторий.
3. В разделе **Environment Variables** добавьте переменные (см. `.env.example`):
   - `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`
   - `JWT_SECRET` — длинная случайная строка
   - `NEXT_PUBLIC_API_URL` — публичный домен сервиса `api` (например, `https://api.yourdomain.com`)
   - `CORS_ORIGIN` — публичный домен сервиса `web` (например, `https://app.yourdomain.com`)
   - `TG_API_ID` и `TG_API_HASH` — получите на [my.telegram.org](https://my.telegram.org) (раздел *API development tools*)
4. В настройках сервисов в Coolify привяжите домены:
   - для **`web`** — домен панели (`https://app.yourdomain.com:3000`)
   - для **`api`** — домен API (`https://api.yourdomain.com:4000`)
5. Нажмите **Deploy**. Coolify соберёт все 4 сервиса, автоматически применит схему Prisma к PostgreSQL и поднимет persistent volumes для сессий WhatsApp (`wa_sessions`) и Telegram (`tg_sessions`).

## Как добавить MAX (Этап 2)

В `prisma/schema.prisma` и `worker-bridge.ts` уже заложен канал `MAX`. Чтобы подключить его позже, достаточно добавить контейнер `max-worker`, слушающий Redis-канал `worker:cmd:MAX` и публикующий события в `worker:events`.
