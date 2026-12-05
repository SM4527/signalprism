#!/usr/bin/env bash
# Stop the sample stack.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose -f docker/compose.yaml down
