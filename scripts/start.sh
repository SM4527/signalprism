#!/usr/bin/env bash
# Start the sample stack on http://127.0.0.1:8500.
set -euo pipefail
cd "$(dirname "$0")/.."
docker network inspect prism >/dev/null 2>&1 || docker network create prism
docker compose -f docker/compose.yaml up -d --build
