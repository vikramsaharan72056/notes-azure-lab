#!/usr/bin/env bash
# Day-to-day operations on the server.
#   ./iefms.sh status | update | logs [service] | escalate | backup | stop | start
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
case "${1:-status}" in
  status)   docker compose ps; docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}' | grep iefms ;;
  update)   # new images from CI, then a rolling restart of the app containers (data stays)
            docker compose pull api web functions migrate && docker compose up -d api web functions && docker image prune -f ;;
  logs)     docker compose logs --tail 100 -f "${2:-api}" ;;
  escalate) docker compose exec -T functions curl -s -X POST "http://localhost/api/escalateOverdueNow?code=$FUNCTION_KEY"; echo ;;
  backup)   mkdir -p backups; f="backups/iefms-$(date +%F-%H%M).sql.gz"
            docker compose exec -T postgres pg_dump -U iefms iefms | gzip > "$f"; ls -t backups/*.sql.gz | tail -n +8 | xargs -r rm; echo "$f" ;;
  stop)     docker compose stop ;;
  start)    docker compose up -d ;;
  *)        echo "usage: $0 status|update|logs [service]|escalate|backup|stop|start" >&2; exit 1 ;;
esac
