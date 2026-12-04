import { z } from "zod";

/** Tags the enrichment needs, with the one unit each is read in. Everything else is dropped by the trim. */
export const NEEDED_TAGS: Readonly<Record<string, string>> = {
  "us-gaap:EarningsPerShareDiluted": "USD/shares",
  "us-gaap:EarningsPerShareBasic": "USD/shares",
  "us-gaap:StockholdersEquity": "USD",
  "us-gaap:StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest": "USD",
  "us-gaap:MinorityInterest": "USD",
  "us-gaap:CommonStockSharesOutstanding": "shares",
  "dei:EntityCommonStockSharesOutstanding": "shares",
};

/** Bumped when the trim learns to keep something new; cached rows from an older trim may need one more fetch. */
export const TRIM_VERSION = 2;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/** The envelope only: unneeded tags are never validated, so an odd shape in one cannot fail the trim. */
export const rawEnvelopeSchema = z.object({
  cik: z.union([z.number(), z.string()]),
  entityName: z.string(),
  facts: z.record(z.string(), z.record(z.string(), z.unknown())),
});

/** One fact of a needed tag as SEC publishes it. `val` is a JSON number; the trim turns it into a string at once. */
export const rawFactSchema = z.object({
  start: z.string().regex(DATE).optional(),
  end: z.string().regex(DATE),
  val: z.number().finite(),
  accn: z.string(),
  form: z.string(),
  filed: z.string().regex(DATE),
});

export const rawTagSchema = z.object({ units: z.record(z.string(), z.array(z.unknown())) });

export const trimmedFactSchema = z.object({
  start: z.string().regex(DATE).optional(),
  end: z.string().regex(DATE),
  val: z.string().regex(DECIMAL),
  form: z.string(),
  filed: z.string().regex(DATE),
  accn: z.string(),
});

/** What `company_facts_cache.facts_json` and the committed fixtures hold. */
export const trimmedFactsSchema = z.object({
  cik: z.string().regex(/^\d{10}$/),
  entityName: z.string(),
  tags: z.record(z.string(), z.array(trimmedFactSchema)),
  /** True when the issuer reports under IFRS (`ifrs-full` facts) or in a non-USD currency, so the us-gaap tags above are empty. */
  foreign: z.boolean().optional(),
});

export type TrimmedFact = z.infer<typeof trimmedFactSchema>;
export type TrimmedFacts = z.infer<typeof trimmedFactsSchema>;
