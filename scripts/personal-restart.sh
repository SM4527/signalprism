#!/usr/bin/env bash
# Rebuild and restart the personal stack. Run by the user only.
# Never uses -v and never touches data/local.
set -euo pipefail
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml up -d --build
