#!/usr/bin/env bash
# Rebuild and restart the personal stack. Run by the user only.
# Never uses -v and never touches data/local.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml down
docker network inspect prism >/dev/null 2>&1 || docker network create prism
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml up -d --build
