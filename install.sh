#!/bin/sh
# One-command install on a Linux server: Docker (if missing) + GRunner voice server in /opt/grunner-voice
set -e
DIR=/opt/grunner-voice
command -v docker >/dev/null 2>&1 || curl -fsSL https://get.docker.com | sh
mkdir -p "$DIR/data"
cd "$DIR"
BASE=https://raw.githubusercontent.com/zeithub-team/grunner-voice-server/main
curl -fsSL "$BASE/relay.js" -o relay.js
curl -fsSL "$BASE/docker-compose.yml" -o docker-compose.yml
chown -R 1000:1000 data
docker compose up -d
# Open ports if ufw is active
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q active; then ufw allow 9988/udp; ufw allow 9989/tcp; fi
IP=$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')
echo
echo "GRunner voice server is running."
echo "In GRunner: Связь -> Настройки -> Адрес голосового сервера: $IP"
