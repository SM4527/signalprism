import type Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Enricher } from "./enrich/service.ts";
import { ingestBatch, ingestFiling, type IngestInput } from "./ingest.ts";
import { parseForm4 } from "./sec/form4-parser.ts";
import { buildSignals } from "./signals/signal-builder.ts";
import { normalizeTicker } from "./sec/ticker.ts";
import { addDays } from "./signals/dates.ts";
import { upsertCompany } from "./store/companies.ts";
import { ingestF13Filing } from "./investors/f13-ingest.ts";
import { ingestStakeFiling } from "./investors/stake-ingest.ts";

export const DEFAULT_FIXTURES = join(process.cwd(), "tests", "fixtures");
const DAY_MS = 86_400_000;
const DATE = /\d{4}-\d{2}-\d{2}/g;
const PERIOD = /<periodOfReport>(\d{4}-\d{2}-\d{2})/;

interface Entry {
  file: string;
  accession: string;
  issuerCik?: string;
  /** Calendar days from the period of report to the filing date (default 1). */
  filedAfterDays?: number;
  /**
   * Days (a multiple of 7) back from the seed date: the entry is filed this many days (to 6 more) before `today`, so the
   * sample has signals old enough for returns after filing. Aged entries are left out of the shift calculation and of
   * `sampleBuyAnchors`, so nothing else in the sample changes because they exist.
   */
  ageDays?: number;
}

const periodOf = (xml: string) => PERIOD.exec(xml)?.[1] ?? null;

/** Whole weeks that move the newest fixture filing to the last week before `today`; weekdays are kept. */
function weekShiftDays(items: { period: string | null; after: number }[], today: string): number {
  const newest = Math.max(
    ...items.filter((i) => i.period).map((i) => Date.parse(addDays(i.period!, i.after))),
  );
  return Math.floor((Date.parse(today) - newest) / (7 * DAY_MS)) * 7;
}

/**
 * Seed the sample stack from the fixtures with every date shifted by whole weeks, so the data looks recent.
 * Lag is recomputed from the shifted dates; holiday effects move with the shift and are not asserted.
 * Does nothing when filings already exist.
 */
export function seedSample(db: Database.Database, today: string, fixtures = DEFAULT_FIXTURES): void {
  const inputs = sampleInputs(db, today, fixtures);
  if (inputs) ingestBatch(db, inputs);
}

/**
 * `seedSample` with enrichment: each filing's issuer is prefetched (mock facts and prices, no network) before the
 * filing is ingested, so the seeded signals have enrichment, and their would-be messages the valuation line.
 */
export async function seedSampleEnriched(db: Database.Database, today: string, enricher: Enricher, fixtures = DEFAULT_FIXTURES): Promise<void> {
  const inputs = sampleInputs(db, today, fixtures);
  if (!inputs) return;
  const now = new Date(`${today}T12:00:00Z`);
  const ordered = [...inputs].sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession));
  for (const input of ordered) {
    const enrich = await enricher.prepare({ filedAt: input.filedAt, xml: input.xml, now });
    ingestFiling(db, input, { enrich });
  }
}

/** The manifest's filings with every date shifted by whole weeks, so the data looks recent. */
function shiftedFixtures(today: string, fixtures = DEFAULT_FIXTURES) {
  const manifest: Entry[] = JSON.parse(readFileSync(join(fixtures, "sample", "manifest.json"), "utf8"));
  const raw = manifest.map((e) => ({ e, xml: readFileSync(join(fixtures, "form4", e.file), "utf8") }));
  const shift = weekShiftDays(
    raw.filter(({ e }) => !e.ageDays).map(({ e, xml }) => ({ period: periodOf(xml), after: e.filedAfterDays ?? 1 })),
    today,
  );
  return raw.map(({ e, xml }) => {
    // An aged entry is first shifted into the last week before `today` on its own, then `ageDays` further back.
    const own = e.ageDays ? weekShiftDays([{ period: periodOf(xml), after: e.filedAfterDays ?? 1 }], today) - e.ageDays : shift;
    return { e, xml: xml.replace(DATE, (d) => addDays(d, own)) };
  });
}

/**
 * Where the sample's seeded purchases happened: per ticker, the date and average price of each signal. The mock price
 * series are scaled to these, so a buy price sits inside its stock's 52-week range, near the close of its day.
 */
export function sampleBuyAnchors(today: string, fixtures = DEFAULT_FIXTURES): Map<string, { date: string; price: string }[]> {
  const out = new Map<string, { date: string; price: string }[]>();
  for (const { e, xml } of shiftedFixtures(today, fixtures)) {
    if (e.ageDays) continue; // aged entries must not move the price scaling of existing signals
    const parsed = parseForm4(xml);
    if (!parsed.ok) continue;
    const ticker = normalizeTicker(parsed.form4.tickerRaw, parsed.form4.issuerCik);
    if (!ticker) continue;
    const period = periodOf(xml);
    const [sig] = buildSignals(parsed.form4, period ? addDays(period, e.filedAfterDays ?? 1) : today);
    if (sig) out.set(ticker, [...(out.get(ticker) ?? []), { date: sig.txnDate, price: sig.avgPrice }]);
  }
  return out;
}

/** Upsert the sample companies and return the shifted filings to ingest; null when filings already exist. */
function sampleInputs(db: Database.Database, today: string, fixtures: string): IngestInput[] | null {
  if (db.prepare("SELECT count(*) FROM filing").pluck().get() !== 0) return null;
  const inputs: IngestInput[] = shiftedFixtures(today, fixtures).map(({ e, xml: shifted }) => {
    const parsed = parseForm4(shifted);
    const cik = parsed.ok ? parsed.form4.issuerCik : e.issuerCik!;
    const period = periodOf(shifted);
    if (parsed.ok) {
      const ticker = normalizeTicker(parsed.form4.tickerRaw, cik);
      if (ticker) {
        upsertCompany(db, { cik, ticker, name: parsed.form4.issuerName, source: "in_manual" }, today);
      }
    }
    return {
      accession: e.accession,
      issuerCik: cik,
      filedAt: period ? addDays(period, e.filedAfterDays ?? 1) : today,
      xml: shifted,
    };
  });
  return inputs;
}

/**
 * The sample stack's followed-investor Form 4s (M10): `tests/fixtures/sample/investor-manifest.json`, shifted by the same
 * whole weeks as the main sample so the dates sit together. They go through the same ingest as a filer-list Form 4, so the
 * investor is matched from the filing's owners; their issuers are followed, never on the watch list. Needs the investors
 * seeded first. Does nothing when a followed-investor signal already exists. Returns the filings ingested.
 */
export async function seedSampleInvestorFilings(db: Database.Database, today: string, enricher: Enricher | null = null, fixtures = DEFAULT_FIXTURES): Promise<number> {
  if (db.prepare("SELECT count(*) FROM signal WHERE investor_id IS NOT NULL").pluck().get() !== 0) return 0;
  const shift = weekShiftDays(
    (JSON.parse(readFileSync(join(fixtures, "sample", "manifest.json"), "utf8")) as Entry[])
      .filter((e) => !e.ageDays)
      .map((e) => ({ period: periodOf(readFileSync(join(fixtures, "form4", e.file), "utf8")), after: e.filedAfterDays ?? 1 })),
    today,
  );
  const entries: (Entry & { live?: boolean; recent?: boolean })[] = JSON.parse(readFileSync(join(fixtures, "sample", "investor-manifest.json"), "utf8"));
  const inputs: IngestInput[] = entries.map((e) => {
    const raw = readFileSync(join(fixtures, "form4", e.file), "utf8");
    // `recent` entries (the large buy and its 4/A) are placed so the buy is two days old: the live one stays inside the
    // alert age window whatever the day of the week. Others keep the common shift.
    const own = e.recent ? Math.round((Date.parse(addDays(today, -2)) - Date.parse("2026-11-18")) / 86_400_000) : shift;
    const xml = raw.replace(DATE, (d) => addDays(d, own));
    const period = periodOf(xml);
    // Only the entries marked `live` are live; the rest are historical (as after a backfill). The sample's would-be pushes
    // are the large buy and its 4/A (value doubled, so it pushes again).
    return { accession: e.accession, issuerCik: "0009999001", filedAt: period ? addDays(period, e.filedAfterDays ?? 1) : today, xml, fromFilerCik: "0009999001", historical: !e.live };
  });
  const now = new Date(`${today}T12:00:00Z`);
  for (const input of [...inputs].sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession))) {
    const enrich = enricher ? await enricher.prepare({ filedAt: input.filedAt, xml: input.xml, now }) : undefined;
    ingestFiling(db, input, { enrich, now });
  }
  return inputs.length;
}

/**
 * Mock mode never polls, so the sample's poll history is rebuilt on every startup relative to `now`:
 * an earlier run with one failed company, then a clean run (inserted last, so it is the latest).
 */
export function seedSamplePollRuns(db: Database.Database, now: Date): void {
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const insert = db.prepare(
    "INSERT INTO poll_run (started_at, finished_at, requests, filings_new, signals_new, errors) VALUES (?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    db.prepare("DELETE FROM poll_run").run();
    insert.run(ago(121), ago(120), 20, 0, 0, 1);
    insert.run(ago(21), ago(20), 20, 0, 0, 0);
  })();
}

const US_DATE = /\d{2}\/\d{2}\/\d{4}/g;
const ACTIVIST_FILER = "0009999001";

/**
 * The sample stack's followed-investor 13D/13G filings (M10, 10b): `tests/fixtures/sample/stake-manifest.json`, filed
 * `filedAgoDays` before `today` (the event date is the day before the filing), ingested oldest first through the same
 * code as a filer-list filing. Only the entries marked `live` can alert (the new 13D and the below-5% 13D/A push; the
 * 0.3 pp 13D/A and the 13G/A are digest entries); the rest are historical, as after a backfill. A filing without a file is a
 * legacy list entry. The immediate alerts are stamped the day before `today`; the digest rows two days before, so their summary is due at any startup hour. Needs the
 * investors seeded first. Does nothing when stake filings already exist. Returns the filings ingested.
 */
export function seedSampleStakeFilings(db: Database.Database, today: string, fixtures = DEFAULT_FIXTURES): number {
  if (db.prepare("SELECT count(*) FROM stake_filing").pluck().get() !== 0) return 0;
  const investorId = db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck().get(ACTIVIST_FILER) as number | undefined;
  if (investorId === undefined) return 0;
  const entries: { file?: string; accession: string; form: string; filedAgoDays: number; live?: boolean }[] = JSON.parse(
    readFileSync(join(fixtures, "sample", "stake-manifest.json"), "utf8"),
  );
  const now = new Date(`${addDays(today, -1)}T15:00:00Z`);
  const [m, d, y] = [(x: string) => x.slice(5, 7), (x: string) => x.slice(8, 10), (x: string) => x.slice(0, 4)];
  const items = entries.map((e) => {
    const filedAt = addDays(today, -e.filedAgoDays);
    const event = addDays(filedAt, -1);
    const xml = e.file ? readFileSync(join(fixtures, "sched13", e.file), "utf8").replace(US_DATE, `${m(event)}/${d(event)}/${y(event)}`) : null;
    return { e, filedAt, xml };
  });
  for (const { e, filedAt, xml } of items.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.e.accession.localeCompare(b.e.accession))) {
    ingestStakeFiling(db, { accession: e.accession, filerCik: ACTIVIST_FILER, investorId, formType: e.form, filedAt, xml, historical: !e.live }, now);
  }
  // The digest is due after the first 08:00 ET following its rows' creation. Stamped two days back (15:00Z is 10:00 ET),
  // that is yesterday 08:00 ET, already past at any startup hour of `today` (UTC), so the sample always logs the digest.
  db.prepare("UPDATE notification_log SET created_at = ? WHERE kind = 'stake' AND status = 'held' AND digest = 1").run(`${addDays(today, -2)}T15:00:00.000Z`);
  return entries.length;
}

/**
 * A 13F period is a quarter end. The newest one that a filing can already cover (the latest quarter end at least 45 days
 * before `today`, so a filing dated within 45 days after it is not in the future), then one quarter further back per
 * ~91 days of `periodAgoDays` (90 -> the newest, 181 -> the one before, 270 -> two before).
 */
export function quarterEndFor(today: string, periodAgoDays: number): string {
  const limit = addDays(today, -45);
  let y = Number(limit.slice(0, 4));
  let q = Math.floor((Number(limit.slice(5, 7)) - 1) / 3); // quarter of `limit`, 0-3
  const end = (yy: number, qq: number) => `${yy}-${["03-31", "06-30", "09-30", "12-31"][qq]}`;
  if (end(y, q) > limit) q -= 1;
  q -= Math.floor((periodAgoDays - 1) / 91);
  while (q < 0) { q += 4; y -= 1; }
  return end(y, q);
}

const DASH_DATE = /\d{2}-\d{2}-\d{4}/g;

/**
 * The sample stack's followed-investor 13F filings (M10, 10c): `tests/fixtures/sample/f13-manifest.json`, the synthetic
 * `tests/fixtures/f13/synthetic_*` folders with their period set `periodAgoDays` before `today` and filed `filedAgoDays`
 * before it, ingested oldest first through the same code as a filer-list filing (so the older period is pruned, the
 * RESTATEMENT replaces the period, NEW HOLDINGS is stored unapplied, the malformed ones are parse errors). A 13F never
 * alerts. Run it after the 13D/13G seed (the 13dg CUSIP row) and before any insider signal is ingested: the badge is
 * decided when a signal is created. Needs the investors seeded first. Does nothing when 13F filings already exist.
 */
export function seedSampleF13Filings(db: Database.Database, today: string, fixtures = DEFAULT_FIXTURES): number {
  if (db.prepare("SELECT count(*) FROM f13_filing").pluck().get() !== 0) return 0;
  return ingestF13Manifest(db, today, fixtures, "f13-manifest.json", ACTIVIST_FILER);
}

const SPLITS_FILER = "0009999021";
const SPLITS_EXCLUDED_CUSIP = "910004100";
const SPLITS_EXCLUDED_CIK = "0009700088";

/**
 * The synthetic `sample-splits` investor's three quarters (`f13-splits-manifest.json`, B5b): a 10-for-1 split, a reverse split with a new
 * CUSIP, a CUSIP pair by name, an excluded issuer, a price-only split note, and a quarter whose values are in thousands (the value-units
 * flag). Run after `seedSampleF13Filings`; does nothing when that investor already has 13F filings or is not seeded. Never alerts.
 */
export function seedSampleSplitsFilings(db: Database.Database, today: string, fixtures = DEFAULT_FIXTURES): number {
  if (db.prepare("SELECT count(*) FROM f13_filing WHERE filer_cik = ?").pluck().get(SPLITS_FILER) !== 0) return 0;
  const investorId = db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck().get(SPLITS_FILER) as number | undefined;
  if (investorId === undefined) return 0;
  // The excluded-issuer case uses a made-up issuer that is on no sample list and in no ticker file: its CUSIP is mapped to a made-up CIK
  // (no ticker, so no Ticker page) and excluded by that CIK, so no sample watch-list ticker shows this investor.
  const stamp = `${today}T12:00:00.000Z`;
  db.prepare("INSERT OR IGNORE INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES (?, ?, NULL, 'manual', 1, ?)").run(SPLITS_EXCLUDED_CUSIP.slice(0, 6), SPLITS_EXCLUDED_CIK, stamp);
  db.prepare("INSERT OR IGNORE INTO investor_excluded_issuer (investor_id, issuer_cik, added_by, source_value, created_at) VALUES (?, ?, 'cusip', ?, ?)").run(investorId, SPLITS_EXCLUDED_CIK, SPLITS_EXCLUDED_CUSIP, stamp);
  return ingestF13Manifest(db, today, fixtures, "f13-splits-manifest.json", SPLITS_FILER);
}

function ingestF13Manifest(db: Database.Database, today: string, fixtures: string, manifest: string, defaultFiler: string): number {
  const investorId = db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck().get(defaultFiler) as number | undefined;
  if (investorId === undefined) return 0;
  const entries: { dir: string; accession: string; form: string; periodAgoDays: number; filedAgoDays: number; filerCik?: string }[] = JSON.parse(
    readFileSync(join(fixtures, "sample", manifest), "utf8"),
  );
  const now = new Date(`${today}T12:00:00Z`);
  const dash = (iso: string) => `${iso.slice(5, 7)}-${iso.slice(8, 10)}-${iso.slice(0, 4)}`;
  const items = entries.map((e) => {
    const period = dash(quarterEndFor(today, e.periodAgoDays));
    const read = (f: string) => {
      const path = join(fixtures, "f13", e.dir, f);
      return existsSync(path) ? readFileSync(path, "utf8").replace(DASH_DATE, period) : null;
    };
    return { e, filedAt: addDays(today, -e.filedAgoDays), primaryXml: read("primary_doc.xml")!, infoTableXml: read("infotable.xml") };
  });
  for (const { e, filedAt, primaryXml, infoTableXml } of items.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.e.accession.localeCompare(b.e.accession))) {
    const filerCik = e.filerCik ?? defaultFiler;
    const owner = e.filerCik ? (db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck().get(filerCik) as number | undefined) : investorId;
    if (owner === undefined) continue;
    ingestF13Filing(db, { accession: e.accession, filerCik, investorId: owner, filedAt, primaryXml, infoTableXml }, now);
  }
  return entries.length;
}
