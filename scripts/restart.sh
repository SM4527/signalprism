#!/usr/bin/env bash
# Rebuild and restart the sample stack.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose -f docker/compose.yaml down
docker compose -f docker/compose.yaml up -d --build
