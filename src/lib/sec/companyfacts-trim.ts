import {
  NEEDED_TAGS,
  rawEnvelopeSchema,
  rawFactSchema,
  rawTagSchema,
  trimmedFactsSchema,
  type TrimmedFact,
  type TrimmedFacts,
} from "./companyfacts-schema.ts";
import { monthsBefore } from "../signals/dates.ts";

export type { TrimmedFact, TrimmedFacts };

const PERIODIC_FORM = /^10-[KQ](\/A)?$/;
const KEEP_MONTHS = 36;

const byPeriod = (a: TrimmedFact, b: TrimmedFact) =>
  a.end.localeCompare(b.end) || (a.start ?? "").localeCompare(b.start ?? "");

/**
 * Reduce a full companyfacts JSON to the needed tags: periodic forms (10-K, 10-Q and their amendments) in the
 * tag's one expected unit, about 3 years back from the newest fact, one fact per period (the latest filed wins),
 * sorted. Throws ZodError when the envelope is malformed; a malformed fact of a needed tag is skipped.
 */
export function trimCompanyFacts(raw: unknown): TrimmedFacts {
  const doc = rawEnvelopeSchema.parse(raw);
  const picked = new Map<string, TrimmedFact[]>();
  let foreign = Object.keys(doc.facts["ifrs-full"] ?? {}).length > 0;
  for (const [key, unit] of Object.entries(NEEDED_TAGS)) {
    const [ns, tag] = key.split(":");
    const parsed = rawTagSchema.safeParse(doc.facts[ns]?.[tag]);
    if (!parsed.success) continue;
    // A us-gaap tag filed only in another currency (never in the expected unit) marks a foreign filer.
    if (ns === "us-gaap" && !parsed.data.units[unit] && Object.keys(parsed.data.units).length > 0) foreign = true;
    const latest = new Map<string, TrimmedFact>();
    for (const item of parsed.data.units[unit] ?? []) {
      const f = rawFactSchema.safeParse(item);
      if (!f.success || !PERIODIC_FORM.test(f.data.form)) continue;
      const fact: TrimmedFact = {
        ...(f.data.start ? { start: f.data.start } : {}),
        end: f.data.end,
        val: String(f.data.val),
        form: f.data.form,
        filed: f.data.filed,
        accn: f.data.accn,
      };
      const id = `${fact.start ?? ""}|${fact.end}`;
      const seen = latest.get(id);
      if (!seen || fact.filed > seen.filed || (fact.filed === seen.filed && fact.accn > seen.accn)) latest.set(id, fact);
    }
    picked.set(key, [...latest.values()]);
  }
  // Cutoff from the newest fact in the document, never the clock, so the output is deterministic.
  const newest = [...picked.values()].flat().reduce((m, f) => (f.end > m ? f.end : m), "");
  const cutoff = newest ? monthsBefore(newest, KEEP_MONTHS) : "";
  const tags: Record<string, TrimmedFact[]> = {};
  for (const [key, facts] of picked) {
    const kept = facts.filter((f) => f.end >= cutoff).sort(byPeriod);
    if (kept.length) tags[key] = kept;
  }
  return trimmedFactsSchema.parse({
    cik: String(doc.cik).padStart(10, "0"),
    entityName: doc.entityName,
    tags,
    ...(foreign ? { foreign: true } : {}),
  });
}
