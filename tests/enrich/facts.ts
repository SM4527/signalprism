import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTrimmedFacts } from "@/lib/enrich/fundamentals";
import type { TrimmedFact, TrimmedFacts } from "@/lib/sec/companyfacts-schema";

const DIR = join(process.cwd(), "tests", "fixtures", "companyfacts");

export const loadFacts = (name: string): TrimmedFacts =>
  parseTrimmedFacts(JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")));

/** The value of one fact in a fixture, found by tag, start and end; throws when it is not there. */
export function factVal(f: TrimmedFacts, tag: string, start: string | undefined, end: string): string {
  const hit = f.tags[tag]?.find((x) => x.start === start && x.end === end);
  if (!hit) throw new Error(`fixture has no ${tag} ${start ?? ""}..${end}`);
  return hit.val;
}

let seq = 0;
export const fact = (start: string | undefined, end: string, val: string, form = "10-Q", filed = "2026-05-07"): TrimmedFact => ({
  ...(start ? { start } : {}),
  end,
  val,
  form,
  filed,
  accn: `8888888888-26-${String(++seq).padStart(6, "0")}`,
});

/** Inline facts for cases no fixture file is worth: the trimmed shape with just the given tags. */
export const facts = (tags: Record<string, TrimmedFact[]>): TrimmedFacts => ({
  cik: "0008800001",
  entityName: "Inline Test Corp",
  tags,
});

export const DILUTED = "us-gaap:EarningsPerShareDiluted";
export const BASIC = "us-gaap:EarningsPerShareBasic";
export const SE = "us-gaap:StockholdersEquity";
export const SEI = "us-gaap:StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest";
export const MI = "us-gaap:MinorityInterest";
export const CSSO = "us-gaap:CommonStockSharesOutstanding";
export const DEI = "dei:EntityCommonStockSharesOutstanding";
