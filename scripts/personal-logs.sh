#!/usr/bin/env bash
# Follow personal stack logs. Run by the user only.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml logs -f --tail 100
