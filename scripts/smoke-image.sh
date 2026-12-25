#!/usr/bin/env bash
# Start the quickstart stack from a given image, check that the sample data answers, then remove it.
# Usage: scripts/smoke-image.sh <image>
set -euo pipefail
cd "$(dirname "$0")/.."
export SIGNALPRISM_IMAGE="${1:?image name}"
compose=(docker compose -f docker/compose.quickstart.yml)
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then "${compose[@]}" logs || true; fi
  "${compose[@]}" down -v
}
trap cleanup EXIT

"${compose[@]}" up -d --wait --wait-timeout 180
base=http://127.0.0.1:8500
curl -fsS "$base/api/health" | jq -e '.mode == "mock"'
curl -fsS "$base/api/mcp/signals?days=365" | jq -e '.count > 0'
curl -fsS "$base/api/mcp/ticker/ACMR" | jq -e '.tracked and (.signals | length > 0)'
curl -fsS "$base/api/mcp/investors" | jq -e '.investors | length > 0'
curl -fsS -o /dev/null "$base/"
echo "smoke ok: $SIGNALPRISM_IMAGE"
