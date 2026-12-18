import type Database from "better-sqlite3";
import { FormError } from "../form-action.ts";
import { previewPin, setManualCusip, unresolvedCusips, type PinPreview } from "./cusip.ts";
import { recomputeF13Changes, refreshF13, refreshF13ForCusip6 } from "./f13-changes.ts";
import { looksLikeCusip, resolveExclusions } from "./seed.ts";
import { investorsHoldingCusip6, notifyContext, queueRefresh } from "./f13-summary.ts";

/** Writes behind the Investors screen. Everything throws `FormError` for bad input, so the page shows it and saves nothing. */

export interface FilerInput {
  cik: string;
  label: string | null;
}

export interface InvestorInput {
  slug: string;
  displayName: string;
  style: string | null;
  filers: FilerInput[];
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CIK = /^\d{10}$/;

/** One filer per line: `0001234567 Label text` (the label is optional). */
export function parseFilers(text: string): FilerInput[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [cik, ...rest] = line.split(/\s+/);
      return { cik, label: rest.join(" ") || null };
    });
}

function checkFilers(db: Database.Database, filers: FilerInput[], investorId: number | null) {
  if (filers.length === 0) throw new FormError("add at least one filer CIK");
  const seen = new Set<string>();
  for (const f of filers) {
    if (!CIK.test(f.cik)) throw new FormError(`filer CIK "${f.cik}" must be exactly 10 digits`);
    if (seen.has(f.cik)) throw new FormError(`filer CIK ${f.cik} is listed twice`);
    seen.add(f.cik);
    const owner = db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck().get(f.cik) as number | undefined;
    if (owner !== undefined && owner !== investorId) throw new FormError(`filer CIK ${f.cik} already belongs to another investor`);
  }
}

/**
 * A filer that is new to the list gets a fresh cursor (`backfill_done = 0`), so its first poll is a backfill:
 * 12 months, oldest first, never a push. Existing filers keep their cursor (disable and enable never re-backfills).
 */
function addFiler(db: Database.Database, investorId: number, f: FilerInput) {
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, ?, ?)").run(investorId, f.cik, f.label);
  db.prepare(
    `INSERT INTO filer_cursor (filer_cik, backfill_done) VALUES (?, 0)
     ON CONFLICT (filer_cik) DO UPDATE SET backfill_done = 0, last_accession = NULL, last_error = NULL`,
  ).run(f.cik);
}

export function addInvestor(db: Database.Database, input: InvestorInput, now: Date): void {
  const slug = input.slug.trim();
  const displayName = input.displayName.trim();
  if (!SLUG.test(slug)) throw new FormError("slug must be lowercase letters, digits and dashes (at most 40)");
  if (!displayName) throw new FormError("display name is required");
  if (db.prepare("SELECT 1 FROM investor WHERE slug = ?").get(slug)) throw new FormError(`slug "${slug}" is taken`);
  checkFilers(db, input.filers, null);
  db.transaction(() => {
    const id = db
      .prepare("INSERT INTO investor (slug, display_name, style, enabled, created_at) VALUES (?, ?, ?, 1, ?) RETURNING id")
      .pluck()
      .get(slug, displayName, input.style?.trim() || null, now.toISOString()) as number;
    for (const f of input.filers) addFiler(db, id, f);
  })();
}

/** Edit the name, style and filer list. A removed filer stops being polled; its stored filings stay. */
export function updateInvestor(db: Database.Database, input: InvestorInput): void {
  const row = db.prepare("SELECT id FROM investor WHERE slug = ?").get(input.slug) as { id: number } | undefined;
  if (!row) throw new FormError("unknown investor");
  const displayName = input.displayName.trim();
  if (!displayName) throw new FormError("display name is required");
  checkFilers(db, input.filers, row.id);
  db.transaction(() => {
    db.prepare("UPDATE investor SET display_name = ?, style = ? WHERE id = ?").run(displayName, input.style?.trim() || null, row.id);
    const have = new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(row.id) as string[]);
    const want = new Set(input.filers.map((f) => f.cik));
    for (const cik of have) if (!want.has(cik)) db.prepare("DELETE FROM investor_filer WHERE filer_cik = ?").run(cik);
    for (const f of input.filers) {
      if (have.has(f.cik)) db.prepare("UPDATE investor_filer SET label = ? WHERE filer_cik = ?").run(f.label, f.cik);
      else addFiler(db, row.id, f);
    }
    // A removed or added filer changes the expected filers, the statuses and so which 13F is the investor's current one.
    refreshF13(db, row.id, undefined, { via: "resolution", notify: notifyContext("resolution") });
  })();
}

/** Only flips `enabled`: the cursor is untouched, so enabling again does not re-backfill. */
export function setInvestorEnabled(db: Database.Database, slug: string, enabled: boolean): void {
  if (db.prepare("UPDATE investor SET enabled = ? WHERE slug = ?").run(+enabled, slug).changes === 0) throw new FormError("unknown investor");
}

/** Exclude an issuer for one investor, by ticker or CUSIP. One that does not resolve is kept, listed as unresolved. */
export function addExclusion(db: Database.Database, slug: string, rawValue: string, now: Date): "resolved" | "unresolved" {
  const id = db.prepare("SELECT id FROM investor WHERE slug = ?").pluck().get(slug) as number | undefined;
  if (id === undefined) throw new FormError("unknown investor");
  const value = rawValue.trim().toUpperCase();
  if (!value) throw new FormError("enter a ticker or CUSIP");
  if (!/^[0-9A-Z.\-]{1,9}$/.test(value)) throw new FormError("a ticker or CUSIP uses letters and digits only");
  db.prepare("INSERT OR IGNORE INTO investor_exclusion_unresolved (investor_id, source_value, created_at) VALUES (?, ?, ?)").run(id, value, now.toISOString());
  resolveExclusions(db, now);
  queueRefresh(db, [id], now); // an exclusion can only correct a summary that was already sent
  return db.prepare("SELECT 1 FROM investor_exclusion_unresolved WHERE investor_id = ? AND source_value = ?").get(id, value) ? "unresolved" : "resolved";
}

/** Remove one exclusion, by issuer CIK (resolved) or source value (unresolved). */
export function removeExclusion(db: Database.Database, slug: string, target: { cik?: string; value?: string }): void {
  const id = db.prepare("SELECT id FROM investor WHERE slug = ?").pluck().get(slug) as number | undefined;
  if (id === undefined) throw new FormError("unknown investor");
  const changes = target.cik
    ? db.prepare("DELETE FROM investor_excluded_issuer WHERE investor_id = ? AND issuer_cik = ?").run(id, target.cik).changes
    : db.prepare("DELETE FROM investor_exclusion_unresolved WHERE investor_id = ? AND source_value = ?").run(id, target.value ?? "").changes;
  if (changes === 0) throw new FormError("no such exclusion");
  recomputeF13Changes(db, id); // `excluded` and `in_summary` follow the list
  queueRefresh(db, [id], new Date());
}

/** A pin whose SEC company name differs from the 13F name: nothing is saved until the user confirms. */
export class PinMismatch extends Error {
  readonly preview: PinPreview;
  constructor(preview: PinPreview) {
    super("name mismatch");
    this.preview = preview;
  }
}

/**
 * Pin a CUSIP to a ticker (manual, confirmed); also resolves exclusions that were waiting for that CUSIP. The typed
 * ticker's SEC company name is compared with the 13F name (same normalizer as name matching): a mismatch throws
 * `PinMismatch` unless `confirm` is set. Returns what was linked, for the message.
 */
export function pinCusip(db: Database.Database, cusip: string, ticker: string, now: Date, opts: { confirm?: boolean } = {}): PinPreview {
  const c = cusip.trim().toUpperCase();
  if (!looksLikeCusip(c) && !/^[0-9A-Z]{6,9}$/.test(c)) throw new FormError("not a CUSIP");
  if (!ticker.trim()) throw new FormError("pick a ticker");
  const preview = previewPin(db, c, ticker);
  if (!preview) throw new FormError(`"${ticker.trim().toUpperCase()}" is not in SEC's current ticker list (delisted, renamed or a fund?)`);
  if (!preview.match && !opts.confirm) throw new PinMismatch(preview);
  if (!setManualCusip(db, c, ticker, now)) throw new FormError("not a CUSIP");
  resolveExclusions(db, now);
  queueRefresh(db, investorsHoldingCusip6(db, [c.slice(0, 6)]), now);
  return preview;
}

/** Hide an unresolved CUSIP until a latest 13F with a newer period holds it again. Per cusip6. */
export function dismissCusip(db: Database.Database, cusip6: string, now: Date): void {
  const key = cusip6.trim().toUpperCase().slice(0, 6);
  const periods = (db.prepare("SELECT DISTINCT filer_cik FROM investor_filer").pluck().all() as string[]).flatMap((cik) =>
    unresolvedCusips(db, cik).filter((u) => u.cusip6 === key).map((u) => u.period),
  );
  if (periods.length === 0) throw new FormError("that CUSIP is not unresolved");
  const period = periods.reduce((a, b) => (b > a ? b : a));
  db.prepare(
    `INSERT INTO cusip_dismissal (cusip6, dismissed_at, period_of_report) VALUES (?, ?, ?)
     ON CONFLICT (cusip6) DO UPDATE SET dismissed_at = excluded.dismissed_at, period_of_report = excluded.period_of_report`,
  ).run(key, now.toISOString(), period);
}

/** Undo a dismissal. */
export function undismissCusip(db: Database.Database, cusip6: string): void {
  if (db.prepare("DELETE FROM cusip_dismissal WHERE cusip6 = ?").run(cusip6.trim().toUpperCase().slice(0, 6)).changes === 0) throw new FormError("that CUSIP is not dismissed");
}

/** Confirm an unconfirmed name match as it is. */
export function confirmCusip(db: Database.Database, cusip6: string, now: Date): void {
  const changes = db
    .prepare("UPDATE cusip_map SET confirmed = 1, updated_at = ? WHERE cusip6 = ? AND source = 'name'")
    .run(now.toISOString(), cusip6.trim().toUpperCase()).changes;
  if (changes === 0) throw new FormError("no unconfirmed match for that CUSIP");
  refreshF13ForCusip6(db, [cusip6.trim().toUpperCase()]);
  queueRefresh(db, investorsHoldingCusip6(db, [cusip6.trim().toUpperCase()]), now);
}

