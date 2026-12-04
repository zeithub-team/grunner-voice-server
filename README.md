# GRunner Voice Server

Свой сервер голосовой связи и чата для [GRunner](https://github.com/zeithub-team/grunner-releases): аккаунты, серверы с каналами, голос (Opus) и текстовый чат. Один файл на Node.js, без зависимостей.

## Быстрая установка (Linux)

```sh
curl -fsSL https://raw.githubusercontent.com/zeithub-team/grunner-voice-server/main/install.sh | sudo sh
```

Скрипт ставит Docker (если его нет), запускает сервер в `/opt/grunner-voice` и печатает адрес.

## Вручную

```sh
git clone https://github.com/zeithub-team/grunner-voice-server.git
cd grunner-voice-server
mkdir -p data && sudo chown 1000:1000 data
docker compose up -d
```

Без Docker: Node.js 18+, `DATA_DIR=./data node relay.js`.

## Порты

| Порт | Протокол | Назначение |
|------|----------|------------|
| 9988 | UDP | голос и чат |
| 9989 | TCP | API: аккаунты, серверы, каналы |

Откройте их в фаерволе и у хостера.

## Подключение в GRunner

Как в TeamSpeak: один хост = один сервер.

1. **Связь → «+» → Адрес сервера** — IP или домен, «Подключить».
2. Создайте профиль (ник и пароль; профили свои на каждом сервере).
3. Каналы создаёт любой участник, удаляет — создатель канала или админ.
4. Друзьям просто отправьте IP.

## Настройки

В `docker-compose.yml`, секция `environment`:

| Переменная | Что делает |
|------------|------------|
| `SERVER_NAME` | название сервера в списке (по умолчанию `GRunner`) |
| `ADMIN` | ник админа (по умолчанию — первый зарегистрированный) |

## Данные

Всё хранится в `data/db.json` (аккаунты с хешем пароля scrypt, серверы, каналы). Бэкап — копия этого файла.

## Требования

~30 МБ RAM, 1 vCPU хватает на десятки человек. Трафик ≈ 40 кбит/с на говорящего на каждого слушателя.

## Лицензия

MIT
