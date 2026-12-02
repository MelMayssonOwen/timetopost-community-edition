#!/bin/sh
# One-command install: creates .env with fresh secrets (if missing) and starts Docker Compose.
#   ./install.sh             SQLite (default)
#   ./install.sh --postgres  Postgres
set -eu
cd "$(dirname "$0")"

command -v docker >/dev/null 2>&1 || { echo "Docker is required: https://docs.docker.com/get-docker/"; exit 1; }

rand() { head -c "$1" /dev/urandom | base64 | tr -d '\n=' | tr '+/' '-_'; }

if [ ! -f .env ]; then
  cp .env.example .env
  key=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
  pass=$(rand 18)
  pgpass=$(rand 24)
  sed -i.bak -e "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$key|" \
             -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=$pass|" \
             -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$pgpass|" .env
  rm -f .env.bak
  chmod 600 .env
  echo "Created .env with a new encryption key and admin password."
  echo "Admin user: admin"
  echo "Admin password: $pass"
  echo "Back up .env. The encryption key is needed to read stored account credentials."
else
  echo "Using the existing .env."
fi

files="-f docker-compose.yml"
[ "${1:-}" = "--postgres" ] && files="$files -f docker-compose.postgres.yml"

# shellcheck disable=SC2086
docker compose $files up -d --build

port=$(grep -E '^HOST_PORT=' .env | cut -d= -f2)
port=${port:-3000}
printf "Waiting for the app"
i=0
until curl -fsS "http://localhost:$port/healthz" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo; echo "The app did not become healthy. Check: docker compose logs app"; exit 1; }
  printf "."
  sleep 2
done
echo
echo "TimeToPost Community is running at http://localhost:$port"
