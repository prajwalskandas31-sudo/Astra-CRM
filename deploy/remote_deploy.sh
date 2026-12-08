#!/usr/bin/env bash
# Runs on the server after CI has synced the code: rebuild, verify, and roll back if the new version is unhealthy.
# Usage: deploy/remote_deploy.sh [GIT_SHA]
set -euo pipefail
cd "$(dirname "$0")/.."

SHA="${1:-unknown}"
PORT=$(grep -E '^CRM_PORT=' .env 2>/dev/null | cut -d= -f2 || true)
BASE="http://localhost:${PORT:-8080}"
SERVICES="backend frontend"
# Image names follow the compose project (srinivas-crm for prod, COMPOSE_PROJECT_NAME from .env for dev)
PROJECT=$(grep -E '^COMPOSE_PROJECT_NAME=' .env 2>/dev/null | cut -d= -f2 || true)
PROJECT="${PROJECT:-srinivas-crm}"

[ -f .env ] || { echo "Missing .env (JWT_SECRET_KEY, CRM_PORT) on the server" >&2; exit 1; }
[ -f secrets/credentials.json ] || { echo "Missing secrets/credentials.json on the server" >&2; exit 1; }

# First deploy with the database: create its password once (never changed afterwards, or Postgres refuses it)
if ! grep -qE '^POSTGRES_PASSWORD=.+' .env; then
  echo "==> Creating POSTGRES_PASSWORD in .env"
  printf '\nPOSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)" >> .env
fi
mkdir -p backups

if docker compose ps --status running --services 2>/dev/null | grep -qx db; then
  echo "==> Backing up the database before deploying"
  docker compose exec -T db pg_dump -U crm -d crm -Fc > "backups/pre-deploy-$(date +%Y%m%d-%H%M%S).dump"
  ls -1t backups/pre-deploy-*.dump 2>/dev/null | tail -n +11 | xargs -r rm -f  # keep the last 10
fi

echo "==> Keeping current images for rollback"
for svc in $SERVICES; do
  if docker image inspect "$PROJECT-$svc:latest" >/dev/null 2>&1; then
    docker tag "$PROJECT-$svc:latest" "$PROJECT-$svc:rollback"
  fi
done

echo "==> Building and starting $SHA"
docker compose up -d --build --remove-orphans

echo "==> Verifying"
if bash deploy/smoke_test.sh "$BASE"; then
  echo "$SHA" > .deployed-sha
  docker image prune -f >/dev/null
  echo "==> Deployed $SHA"
  exit 0
fi

echo "==> New version is unhealthy; rolling back" >&2
docker compose logs --tail 60 >&2 || true
for svc in $SERVICES; do
  docker tag "$PROJECT-$svc:rollback" "$PROJECT-$svc:latest" 2>/dev/null || true
done
docker compose up -d --no-build --force-recreate
if bash deploy/smoke_test.sh "$BASE"; then
  echo "==> Rolled back to $(cat .deployed-sha 2>/dev/null || echo 'previous version')" >&2
else
  echo "==> ROLLBACK ALSO UNHEALTHY - manual attention needed" >&2
fi
exit 1
