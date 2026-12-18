#!/usr/bin/env bash
# One-time setup (and safe to re-run) on the Ubuntu server, from the repo checkout:
#   cd ~/notes-azure-lab/deploy/server && PUBLIC_HOST=iefms.veltora.tech ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"
PUBLIC_HOST="${PUBLIC_HOST:-iefms.veltora.tech}"

rand() { openssl rand -hex "${1:-24}"; }

if [ ! -f .env ]; then
  umask 077
  cat > .env <<ENV
PUBLIC_HOST=$PUBLIC_HOST
IMAGE_TAG=latest
WEB_PORT=8190
GRAFANA_PORT=3390
POSTGRES_PASSWORD=$(rand)
DEV_JWT_SECRET=$(rand 32)
GRAFANA_PASSWORD=$(rand 12)
FUNCTION_KEY=$(rand 20)
ENV
  echo "Created .env with fresh secrets (chmod 600)."
fi
set -a; . ./.env; set +a

# Function keys for the HTTP trigger, from .env
mkdir -p functions-secrets
cat > functions-secrets/host.json <<KEYS
{ "masterKey": { "name": "master", "value": "$(rand 24)", "encrypted": false },
  "functionKeys": [{ "name": "default", "value": "$FUNCTION_KEY", "encrypted": false }], "systemKeys": [] }
KEYS
chmod 600 functions-secrets/host.json

for p in "$WEB_PORT" "$GRAFANA_PORT"; do
  if ss -ltnH | awk '{print $4}' | grep -q ":$p\$" && ! docker compose ps --format '{{.Ports}}' 2>/dev/null | grep -q ":$p->"; then
    echo "Port $p is already used by something else. Change it in .env and re-run." >&2; exit 1
  fi
done

docker compose pull
docker compose up -d
echo "Waiting for the migration (full load, delta, validation)..."
# "up -d" already waited for the migration (service_completed_successfully); check its exit code directly.
code=$(docker inspect -f '{{.State.ExitCode}}' "$(docker compose ps -aq migrate)")
if [ "$code" != 0 ]; then docker compose logs migrate | tail -40; echo "Migration failed (exit $code): stopping here." >&2; exit 1; fi
docker compose logs migrate | grep -E "PASS|FAIL|ALL CHECKS" | tail -16

# nginx site (rendered here; installing it needs root)
sed -e "s/__PUBLIC_HOST__/$PUBLIC_HOST/" -e "s/__WEB_PORT__/$WEB_PORT/" -e "s/__GRAFANA_PORT__/$GRAFANA_PORT/" nginx-iefms.conf > nginx-iefms.rendered.conf
NGINX_CMDS="sudo cp $PWD/nginx-iefms.rendered.conf /etc/nginx/sites-available/iefms && sudo ln -sf /etc/nginx/sites-available/iefms /etc/nginx/sites-enabled/iefms && sudo nginx -t && sudo systemctl reload nginx"
if sudo -n true 2>/dev/null; then
  eval "$NGINX_CMDS"
  for _ in $(seq 1 30); do curl -sf -H "Host: $PUBLIC_HOST" http://127.0.0.1/healthz >/dev/null && break; sleep 2; done
  echo "nginx -> web: $(curl -s -H "Host: $PUBLIC_HOST" http://127.0.0.1/healthz)"
else
  echo
  echo "Containers are up. To publish through nginx, run (needs your sudo password):"
  echo "  $NGINX_CMDS"
fi
echo "App on this server: http://127.0.0.1:$WEB_PORT   Grafana: http://127.0.0.1:$GRAFANA_PORT/grafana/ (admin / GRAFANA_PASSWORD in .env)"
