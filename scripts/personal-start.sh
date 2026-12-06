#!/usr/bin/env bash
# Start the personal stack. Run by the user only.
set -euo pipefail
cd "$(dirname "$0")/.."
docker network inspect prism >/dev/null 2>&1 || docker network create prism
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml up -d --build
