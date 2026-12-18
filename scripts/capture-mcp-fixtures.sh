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
# A fixed list, so every returns case is covered: IRBR (newest filing: pending, baseDate and targetDate null) and GSBD
# (price provider has no data: unavailable, not_found). Both must exist on the sample stack.
tickers="IRBR GSBD"
for t in $tickers; do fetch "ticker/$t" "ticker-$t.json"; done
# Followed investors (SignalPrism 0.6.0): the sample-activist investor, every source on signals, and SMPLX, an issuer the
# investor excludes and that is not on the watch list (served only with source=all).
fetch "investors?days=400" investors.json
fetch "investor/sample-activist" investor-sample-activist.json
fetch "signals?days=400&source=all" signals-all-sources.json
fetch "ticker/SMPLX?source=all" ticker-SMPLX.json
# 0.6.1: FRNW is in a followed 13F but not on the watch list: 200 with tracked false
fetch "ticker/FRNW" ticker-FRNW.json
# 13F quarter-over-quarter changes (SignalPrism 0.7.0, for prism-mcp 0.11.0): the per-investor and all-investor endpoints, with the
# default parameters, every kind, and the partly filed quarter (2026-06-30: a filer is missing). The sample's three quarters are fixed.
all_kinds="new,added,trimmed,exited,unchanged,not_reported"
fetch "investor/sample-activist/changes" investor-changes-sample-activist.json
fetch "investor/sample-activist/changes?kinds=$all_kinds&limit=50" investor-changes-sample-activist-all.json
fetch "investor/sample-activist/changes?period=2026-06-30&kinds=$all_kinds&limit=50" investor-changes-sample-activist-filer-missing.json
fetch "changes" changes.json
fetch "changes?kinds=$all_kinds&limit=50" changes-all.json
fetch "changes?period=2026-06-30" changes-filer-missing.json

for f in "$tmp"/*.json; do mv -f "$f" "$out/$(basename "$f")"; done
echo "captured status, signals, clusters, ticker-IRBR, ticker-GSBD, investors, investor-sample-activist, signals-all-sources, ticker-SMPLX, ticker-FRNW, investor-changes-sample-activist (3), changes (3)"
