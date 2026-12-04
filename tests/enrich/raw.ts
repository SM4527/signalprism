import { NEEDED_TAGS, type TrimmedFacts } from "@/lib/sec/companyfacts-schema";

/** A trimmed fixture back in the shape SEC serves (`/api/xbrl/companyfacts`), so the real trim code runs in tests. */
export function toRawCompanyFacts(t: TrimmedFacts): string {
  const facts: Record<string, Record<string, { units: Record<string, unknown[]> }>> = {};
  for (const [key, list] of Object.entries(t.tags)) {
    const [ns, tag] = key.split(":");
    facts[ns] ??= {};
    facts[ns][tag] = {
      units: {
        [NEEDED_TAGS[key]]: list.map((f) => ({ ...f, val: Number(f.val), fy: 2026, fp: "Q3" })),
      },
    };
  }
  return JSON.stringify({ cik: Number(t.cik), entityName: t.entityName, facts });
}
