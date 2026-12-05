#!/usr/bin/env bash
# Capture /api/mcp/* responses from the running SAMPLE stack (:8500) into tests/fixtures/mcp/ for prism-mcp.
# Each endpoint is retried for up to ~60 s until it returns valid, non-empty JSON (the app answers /api/health before
# the MCP routes are ready). Everything is captured into a temp directory first and moved into place only when every
# capture succeeded, each file by an atomic rename; on any failure the existing fixtures are left untouched and the
# script exits non-zero.
set -euo pipefail
cd "$(dirname "$0")/.."
base=${MCP_BASE:-http://127.0.0.1:8500/api/mcp}   # override only to test the script against a fake server
out=tests/fixtures/mcp
retries=${CAPTURE_RETRIES:-30}   # 30 tries, 2 s apart
mkdir -p "$out"
tmp=$(mktemp -d "$out/.capture.XXXXXX")   # same filesystem as $out, so mv is an atomic rename
trap 'rm -rf "$tmp"' EXIT

# Exit 0 when the file holds valid JSON that is not empty ({}, [] and null count as empty).
valid_json() {
  node -e '
    const t = require("node:fs").readFileSync(process.argv[1], "utf8");
    let v;
    try { v = JSON.parse(t); } catch { process.exit(1); }
    const empty = v === null || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && Object.keys(v).length === 0);
    process.exit(empty ? 1 : 0);
  ' "$1"
}

# fetch <path-with-query> <file>: retry until the response is valid, non-empty JSON.
fetch() {
  local url="$base/$1" file="$tmp/$2" i
  for ((i = 1; i <= retries; i++)); do
    if curl -fsS --max-time 10 "$url" -o "$file" 2>/dev/null && valid_json "$file"; then return 0; fi
    sleep 2
  done
  echo "capture failed: $url did not return valid non-empty JSON after $retries tries; fixtures untouched" >&2
  return 1
}

fetch "status" status.json
fetch "signals?days=400" signals.json
fetch "signals?days=400&includePlan=true" signals-with-plan.json
fetch "signals?days=400&includeRoundTrips=true" signals-with-round-trips.json
fetch "clusters?days=400" clusters.json
ticker=$(sed -n 's/.*"ticker":"\([A-Z.-]*\)".*/\1/p' "$tmp/signals.json" | head -1)
if [ -z "$ticker" ]; then echo "capture failed: no ticker found in signals.json; fixtures untouched" >&2; exit 1; fi
fetch "ticker/$ticker" "ticker-$ticker.json"

for f in "$tmp"/*.json; do mv -f "$f" "$out/$(basename "$f")"; done
echo "captured status, signals, clusters, ticker-$ticker"
