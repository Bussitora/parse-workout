# parse-workout

Парсер тренировок из облака Xiaomi Fitness и Garmin Connect. Публикует GPX-треки в `workout` и расширенный архив Garmin в проверенный приватный репозиторий тренировок.

Логин — email/телефон и пароль Xiaomi, без cookie. Секреты хранятся в этом репозитории: Settings → Secrets and variables → Actions.

## Локальный запуск

1. Скопируйте `.env.example` в `.env`.
2. Заполните `XIAOMI_USERNAME` и `XIAOMI_PASSWORD`.
3. Запуск:

```bash
npm ci
npm test
node src/cli.js --out ./out
```

Регион по умолчанию `de` (Германия). При необходимости задайте `XIAOMI_REGION` (`ru`, `cn`, `sg`, `us`, `i2`).

Если Xiaomi потребует captcha или SMS, автоматический вход не завершится — это ограничение облака, не парсера.

## GitHub Actions

Каждый день workflow забирает тренировки и пушит GPX в `workout`.

| Secret | Зачем |
| --- | --- |
| `XIAOMI_USERNAME` | email или телефон аккаунта Xiaomi |
| `XIAOMI_PASSWORD` | пароль Xiaomi |
| `WORKOUT_TOKEN` | fine-grained PAT с Contents: Read and write на репозиторий `workout` |
| `XIAOMI_USER_ID` | числовой userId, чтобы Actions входили без повторного SMS |
| `XIAOMI_PASS_TOKEN` | сессия Xiaomi для GitHub Actions |
| `XIAOMI_REGION` | необязательно, по умолчанию `de` |
| `XIAOMI_TIMEZONE` | необязательно, по умолчанию `Asia/Yekaterinburg` |
| `WORKOUT_REPO` | необязательно, по умолчанию `<github-user>/workout` |

Пароль нельзя коммитить в git.

## Garmin Connect

Необязательно: если секрета `GARMIN_API_KEY` нет, шаг пропускается, а сбой Garmin не мешает публикации файлов Xiaomi.

Используется официальный [Garmin Connect Personal API](https://github.com/garmin/connect-personal-api-python) (только чтение). Ключ создаётся в Garmin Connect: Настройки → Личный API-ключ; живёт до года, потом его нужно пересоздать и обновить секрет.

| Secret | Зачем |
| --- | --- |
| `GARMIN_API_KEY` | личный API-ключ Garmin Connect |

Garmin отдаёт оригинальный FIT в ZIP. GPX по-прежнему называются `<дата>_<время UTC>_<тип>_garmin.gpx` и содержат маршрут, пульс, высоту и каденс.

В расширенном архиве сохраняются:

- `garmin/activities/<id>.fit` — исходная запись Garmin, включая занятия без GPS, если Garmin отдаёт FIT.
- `garmin/activities/<id>.json` — дистанция, время таймера и с паузами, пульс, мощность и беговая динамика, если эти данные есть. Там же круги, события таймера и шаги структурированной тренировки из FIT; план тренировки Garmin Connect сохраняется при наличии.
- `garmin/wellness/heart-rate-zones.json` — текущие настройки зон Garmin; `garmin/wellness/<YYYY-MM>/` — сон, ВСР, ежедневный пульс в покое, VO₂max и Body Battery. Файлы этого каталога сохраняют ответы Garmin; отчёт в папке тренировок выделяет из них показатели восстановления.

Для локального запуска установи зависимости командой `npm ci`, затем запусти `node src/garmin-cli.js --out ./out`. По умолчанию запрашиваются последние 60 дней. Для загрузки прошлых тренировок укажи `--start-date YYYY-MM-DD` или передай `garmin_start_date` при ручном запуске GitHub Actions. `--wellness-start-date` позволяет задать отдельный период для данных восстановления, которые запрашиваются целыми месяцами. Пропущенный ответ на один запрос восстановления не мешает выгрузить остальные.

Для локального переноса в папку тренировок используй `node src/publish.js out <путь-к-workout>`. GitHub Actions публикует FIT и дополнительные данные после проверки, что целевой репозиторий недоступен без авторизации. Если подтвердить это не удаётся, публикуются GPX.

Если одну пробежку записали и Garmin, и Xiaomi (старт отличается не больше чем на 3 минуты), остаётся файл Garmin: копия Xiaomi не публикуется, а уже опубликованная удаляется из `workout`.
