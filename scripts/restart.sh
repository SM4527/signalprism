#!/usr/bin/env bash
# Rebuild and restart the sample stack.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose -f docker/compose.yaml down
docker network inspect prism >/dev/null 2>&1 || docker network create prism
docker compose -f docker/compose.yaml up -d --build
