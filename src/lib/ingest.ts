import type Database from "better-sqlite3";
import { parseForm4 } from "./sec/form4-parser.ts";
import { recomputeIssuer } from "./signals/recompute.ts";
import { persistSignals } from "./signals/persist.ts";
import { stampSuperinvestor } from "./investors/superinvestor.ts";
import { buildSignals } from "./signals/signal-builder.ts";
import { repushOnAmendment } from "./signals/supersede.ts";
import { saveFilerParseError, saveFiling, saveParseError } from "./store/filings.ts";
import { formatEt } from "./format.ts";
import { markFollowedIssuer, matchInvestors } from "./investors/match.ts";
import { normalizeTicker } from "./sec/ticker.ts";
import { evaluateAlerts } from "./notify/evaluate.ts";
import { addDays } from "./signals/dates.ts";
import type { SignalRow } from "./signals/issuer-rows.ts";

export interface IngestInput {
  accession: string;
  /** Known from the submissions list; used when the XML cannot be parsed. */
  issuerCik: string;
  /** `YYYY-MM-DD`, from the submissions JSON (the XML does not carry it). */
  filedAt: string;
  xml: string;
  /** Set during a company's first poll: its signals are historical whatever the filing date. */
  historical?: boolean;
  /** Set when the filing came from a followed filer's list: `issuerCik` is then the filer's CIK, not an issuer. */
  fromFilerCik?: string;
}

export interface IngestContext {
  /** The clock for the age rule (default: the real time). */
  now?: Date;
  /** A filing older than this many ET days at ingest is historical (default 3). */
  maxAgeDays?: number;
  /**
   * Runs inside the transaction, after the issuer is recomputed and just before alerts are evaluated, with the new
   * signal ids and the signals they replaced. It must be synchronous and must not throw (enrichment from caches).
   */
  enrich?: (signalIds: number[], replaced: Map<number, SignalRow>) => void;
}

export const DEFAULT_MAX_AGE_DAYS = 3;

/** Historical signals are recorded but never alerted. */
export function isHistorical(input: IngestInput, ctx: IngestContext): boolean {
  const today = formatEt((ctx.now ?? new Date()).toISOString()).slice(0, 10);
  return !!input.historical || input.filedAt < addDays(today, -(ctx.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS));
}

export interface IngestResult {
  status: "ok" | "duplicate" | "parse_error";
  signalIds: number[];
  /** Amending signals that should push again (value moved more than 20% or was unknown). */
  repushIds: number[];
}

/** Parse, store, build signals, then recompute the issuer, all in one transaction. */
export function ingestFiling(db: Database.Database, input: IngestInput, ctx: IngestContext = {}): IngestResult {
  return db.transaction((): IngestResult => {
    const none = { signalIds: [], repushIds: [] };
    if (db.prepare("SELECT 1 FROM filing WHERE accession_no = ?").get(input.accession)) {
      return { status: "duplicate", ...none };
    }
    const parsed = parseForm4(input.xml);
    if (!parsed.ok) {
      if (input.fromFilerCik) saveFilerParseError(db, input.accession, input.fromFilerCik, input.filedAt, parsed.error);
      else saveParseError(db, input.accession, input.issuerCik, input.filedAt, parsed.error);
      return { status: "parse_error", ...none };
    }
    const form = parsed.form4;
    const saved = saveFiling(db, input.accession, input.filedAt, form);
    const signals = buildSignals(form, input.filedAt);
    if (signals.length === 0 && form.formType !== "4/A") return { status: "ok", ...none };

    // A filing from a followed investor (any reporting owner in investor_filer) is matched here, whichever path found it.
    const investorIds = matchInvestors(db, form.owners);
    const watched = db.prepare("SELECT active FROM company WHERE cik = ?").pluck().get(form.issuerCik) === 1;
    const origin = signals.map((_, i) => ({
      investorId: investorIds[i] ?? null,
      source: investorIds[i] != null && !watched ? ("investor" as const) : ("watchlist" as const),
    }));
    if (origin.some((o) => o.investorId !== null)) {
      const mapped = db.prepare("SELECT ticker FROM ticker_map WHERE cik = ? ORDER BY ticker LIMIT 1").pluck().get(form.issuerCik) as string | undefined;
      const ticker = normalizeTicker(form.tickerRaw, form.issuerCik) ?? mapped ?? null;
      markFollowedIssuer(db, { cik: form.issuerCik, ticker, name: form.issuerName }, (ctx.now ?? new Date()).toISOString());
    }
    const signalIds = persistSignals(db, saved.filingId, form.issuerCik, saved.ownerIds, signals, isHistorical(input, ctx), origin);
    stampSuperinvestor(db, signalIds);
    const anchor = signals.map((s) => s.txnDate).sort().at(-1) ?? form.periodOfReport ?? input.filedAt;
    const { replaced, rows } = recomputeIssuer(db, form.issuerCik, anchor);
    const repushIds = signalIds.filter((id) => {
      const before = replaced.get(id);
      const after = rows.find((r) => r.id === id)!;
      return replaced.has(id) && repushOnAmendment(before, after);
    });
    ctx.enrich?.(signalIds, replaced);
    evaluateAlerts(db, { issuerCik: form.issuerCik, newSignalIds: signalIds, replaced, repushIds, now: ctx.now ?? new Date() });
    return { status: "ok", signalIds, repushIds };
  })();
}

/** Ingest in ascending filing order (oldest first), so every run sees history before the present. */
export function ingestBatch(db: Database.Database, inputs: IngestInput[], ctx: IngestContext = {}): IngestResult[] {
  return [...inputs]
    .sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession))
    .map((i) => ingestFiling(db, i, ctx));
}
