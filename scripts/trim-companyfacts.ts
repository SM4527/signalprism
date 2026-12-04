/**
 * Usage: npm run trim:facts [rawDir] [outDir]
 * Reads the companyfacts JSONs you saved from SEC in tests/fixtures/companyfacts/raw/ and writes trimmed copies
 * (only the tags the enrichment needs) next to it. Offline: it never fetches anything.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trimCompanyFacts } from "../src/lib/sec/companyfacts-trim.ts";

const root = join(process.cwd(), "tests", "fixtures", "companyfacts");
const rawDir = process.argv[2] ?? join(root, "raw");
const outDir = process.argv[3] ?? root;
mkdirSync(outDir, { recursive: true });

for (const file of readdirSync(rawDir).filter((f) => f.endsWith(".json")).sort()) {
  const trimmed = trimCompanyFacts(JSON.parse(readFileSync(join(rawDir, file), "utf8")));
  const body = JSON.stringify(trimmed, null, 1) + "\n";
  writeFileSync(join(outDir, file), body);
  console.log(`${file}: ${Object.keys(trimmed.tags).length} tags, ${(body.length / 1024).toFixed(1)} KB`);
}
