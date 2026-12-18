import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { formatUsd } from "../format.ts";
import { clip, LIMITS, type Alert, type PortfolioHint } from "../notify/format.ts";
import { loadNotificationConfig } from "../queries/rules.ts";
import { nextQuarterEnd, previousQuarterEnd } from "./f13-deadline.ts";
import { labelTicker } from "./label.ts";
import { reportDates } from "./f13-report.ts";

/**
 * 13F quarter summaries and corrections (plan 8). Everything that decides, builds or queues a 13F notification is here.
 *
 * - `summaryGate` / `correctionGate`: pure answers with every failing reason (the `f13:summary` script prints them).
 * - `buildSummary` / `buildCorrection`: the exact title and body, read from `f13_change`; no network, no queue.
 * - `queueF13Notifications`: inserts `held` rows into `notification_log` (kind `f13`) and records what was sent on
 *   `f13_period` (`summary_sent_at`, `summary_items_json`). It runs only when a caller passes a `NotifyContext`
 *   (`refreshF13`'s `notify` option); migrations, backfills, startup and the daily tick never do.
 * - Delivery (quiet hours, held queue, digest, shared cap, at-least-once) is `notify/deliver.ts`, unchanged.
 */

/** `poll` = a live poll ingested a 13F; `resolution` = a filer flag was resolved or a filer was added/removed; `refresh` = a pin, CUSIP or exclusion change. */
export type NotifyTrigger = "poll" | "resolution" | "refresh";

export interface NotifyContext {
  /** True in mock mode (the sample stack): nothing is ever queued. */
  mock: boolean;
  trigger: NotifyTrigger;
  /** What caused this evaluation: a filing (its period may differ from the evaluated one) and/or a stable id of a resolution. */
  cause?: { accession?: string; filedAt?: string; period?: string; id?: string };
}

/** A first summary may be sent only by these triggers; every trigger may correct an already-sent one. */
const FIRST_TRIGGERS: readonly NotifyTrigger[] = ["poll", "resolution"];
const FIRST_COMPLETED_VIA = ["poll", "resolution"];
export const SUMMARY_MAX_FILING_AGE_DAYS = 14;
export const SUMMARY_MAX_QUARTER_AGE_DAYS = 120;
/** A correction is sent for a summarized period that is among the latest quarter and the two before it. */
export const CORRECTION_QUARTERS = 2;

const MINUS = "\u2212";
const DISCLAIMER = "Past positions from public filings, not recommendations.";

export const quarterLabel = (period: string): string => `Q${Math.ceil(Number(period.slice(5, 7)) / 3)} ${period.slice(0, 4)}`;

const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The latest quarter end on or before `today`. */
function latestQuarterEnd(today: string): string {
  const y = Number(today.slice(0, 4));
  for (const q of [`${y}-12-31`, `${y}-09-30`, `${y}-06-30`, `${y}-03-31`, `${y - 1}-12-31`]) if (q <= today) return q;
  return `${y - 1}-12-31`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Items

/** One listed line, also what is stored in `f13_period.summary_items_json` (what was sent). */
export interface SummaryItem {
  cusip: string;
  name: string;
  ticker: string | null;
  kind: string;
  sharesChange: string | null;
  sharesChangePct: string | null;
  splitRatio: string | null;
  /** The change note in short form ("CUSIP changed", "split-adjusted 10-for-1", "check: possible split"), or null. Text only, never compared. */
  shortNote?: string | null;
}

interface LiveItem extends SummaryItem {
  note: string | null;
  issuerCik: string | null;
  valuePrev: string | null;
  valueNow: string | null;
  pctPrev: string | null;
  pctNow: string | null;
}

/**
 * The items a summary lists: every `in_summary` row of the period's diff (new, exited, the big added/trimmed), plus an
 * unchanged position that was split-adjusted. Excluded issuers are never listed; `not_reported` never is.
 */
export function summaryItems(db: Database.Database, investorId: number, period: string): LiveItem[] {
  const rows = db
    .prepare(
      `SELECT c.cusip, c.kind, c.shares_change, c.shares_change_pct, c.split_ratio, c.note, c.value_prev, c.value_now, c.pct_prev, c.pct_now,
              coalesce(a.name_of_issuer, b.name_of_issuer, c.cusip) AS name, coalesce(a.issuer_cik, b.issuer_cik) AS issuer_cik
       FROM f13_change c
       LEFT JOIN f13_position a ON a.investor_id = c.investor_id AND a.period = c.period AND a.cusip = c.cusip
       LEFT JOIN f13_position b ON b.investor_id = c.investor_id AND b.period = c.prev_period AND b.cusip = coalesce(c.previous_cusip, c.cusip)
       WHERE c.investor_id = ? AND c.period = ? AND c.excluded = 0 AND c.kind <> 'not_reported'
         AND (c.in_summary = 1 OR (c.kind = 'unchanged' AND c.split_ratio IS NOT NULL))
       ORDER BY c.cusip`,
    )
    .all(investorId, period) as Record<string, string | null>[];
  return rows.map((r) => ({
    cusip: r.cusip!, name: r.name!, kind: r.kind!, sharesChange: r.shares_change, sharesChangePct: r.shares_change_pct, splitRatio: r.split_ratio,
    ticker: labelTicker(db, r.issuer_cik ?? null, r.cusip!.slice(0, 6)), issuerCik: r.issuer_cik ?? null, note: r.note,
    valuePrev: r.value_prev, valueNow: r.value_now, pctPrev: r.pct_prev, pctNow: r.pct_now,
  }));
}

/** The notes of one row in short form, joined: `CUSIP changed`, `split-adjusted 10-for-1`, `check: possible split`. */
export function shortNote(i: { note: string | null; splitRatio: string | null }, withSplit = true): string | null {
  const parts: string[] = [];
  if (i.note?.includes("CUSIP changed")) parts.push("CUSIP changed");
  if (i.splitRatio && withSplit) parts.push(`split-adjusted ${i.splitRatio}`);
  if (i.note && /possible split|suggests/.test(i.note)) parts.push("check: possible split");
  return parts.length ? parts.join(", ") : null;
}

const toStored = (i: LiveItem | SummaryItem): SummaryItem => ({
  cusip: i.cusip, name: i.name, ticker: i.ticker, kind: i.kind, sharesChange: i.sharesChange, sharesChangePct: i.sharesChangePct, splitRatio: i.splitRatio,
  shortNote: "note" in i ? shortNote(i as LiveItem) : (i.shortNote ?? null),
});
const withNote = (text: string, n: string | null | undefined) => (n ? `${text} (${n})` : text);

/** Size of the change in dollars, to order the listing (new: value now; exited: value before). */
export function changeWeight(kind: string, valuePrev: string | null, valueNow: string | null): Decimal {
  if (kind === "new") return new Decimal(valueNow ?? 0);
  if (kind === "exited" || kind === "not_reported") return new Decimal(valuePrev ?? 0);
  return new Decimal(valueNow ?? 0).minus(valuePrev ?? 0).abs();
}
const weight = (i: LiveItem): Decimal => changeWeight(i.kind, i.valuePrev, i.valueNow);
const byWeight = (a: LiveItem, b: LiveItem) => weight(b).cmp(weight(a)) || a.cusip.localeCompare(b.cusip);

/** `2.1M`, `400K`, `950`: one decimal at most, no trailing zero. */
export function compactShares(v: string): string {
  const d = new Decimal(v).abs();
  const [div, unit] = d.gte(1e9) ? [1e9, "B"] : d.gte(1e6) ? [1e6, "M"] : d.gte(1e3) ? [1e3, "K"] : [1, ""];
  return `${d.div(div).toDecimalPlaces(1).toFixed()}${unit}`;
}
const signedShares = (v: string) => `${new Decimal(v).isNeg() ? MINUS : "+"}${compactShares(v)}`;
const signedPct = (v: string) => `${new Decimal(v).isNeg() ? MINUS : "+"}${new Decimal(v).abs().toDecimalPlaces(1).toFixed()}%`;
const pct1 = (v: string) => `${new Decimal(v).toDecimalPlaces(1).toFixed()}%`;

/** `new 2.1M sh`, `added +1.2M sh (+15%)`, `exited`: the change in words, for corrections and the line text. */
function describe(i: SummaryItem): string {
  switch (i.kind) {
    case "new":
      return withNote(`new ${i.sharesChange ? compactShares(i.sharesChange) : "?"} sh`, i.shortNote);
    case "exited":
      return withNote("exited", i.shortNote);
    case "added":
    case "trimmed":
      return withNote(`${i.kind} ${i.sharesChange ? `${signedShares(i.sharesChange)} sh` : ""}${i.sharesChangePct ? ` (${signedPct(i.sharesChangePct)})` : ""}`.replace("  ", " ").trim(), i.shortNote);
    default:
      return withNote(i.kind, i.shortNote);
  }
}

function heldVia(db: Database.Database, issuerCik: string | null): "direct" | "funds" | null {
  if (!issuerCik) return null;
  const c = db.prepare("SELECT in_direct, in_funds FROM company WHERE cik = ?").get(issuerCik) as { in_direct: number; in_funds: number } | undefined;
  return c?.in_direct ? "direct" : c?.in_funds ? "funds" : null;
}

/** The name of an item in a line: ticker (else a clipped company name), with the portfolio marker the hint allows (booleans only). */
function label(db: Database.Database, i: LiveItem, hint: PortfolioHint): string {
  const base = i.ticker ?? clip(i.name, 30);
  const via = hint === "off" ? null : heldVia(db, i.issuerCik);
  if (!via) return base;
  return hint === "flag" ? `${base} ★` : `${base} (${via === "direct" ? "held directly" : "held via funds"})`;
}

function line(db: Database.Database, i: LiveItem, hint: PortfolioHint): string {
  const name = label(db, i, hint);
  const note = shortNote(i, i.kind !== "unchanged");
  switch (i.kind) {
    case "new":
      return withNote(`New: ${name} ${compactShares(i.sharesChange ?? "0")} sh (${[i.valueNow ? formatUsd(i.valueNow) : null, i.pctNow ? `${pct1(i.pctNow)} of portfolio` : null].filter(Boolean).join(", ")})`, note);
    case "exited":
      return withNote(`Exited: ${name}${i.pctPrev ? ` (was ${pct1(i.pctPrev)})` : ""}`, note);
    case "added":
    case "trimmed":
      return withNote(`${i.kind === "added" ? "Added" : "Trimmed"}: ${name} ${i.sharesChange ? `${signedShares(i.sharesChange)} sh` : ""}${i.sharesChangePct ? ` (${signedPct(i.sharesChangePct)})` : ""}`.replace("  ", " "), note);
    default:
      // Unchanged, listed because it was split-adjusted: the note is the split itself.
      return withNote(`Split-adjusted: ${name} ${i.splitRatio}, unchanged`, note);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Period facts

interface PeriodFacts {
  investorName: string;
  enabled: boolean;
  status: string | null;
  diffFinal: boolean;
  completedVia: string | null;
  summarySentAt: string | null;
  correctedAt: string | null;
  itemsJson: string | null;
  /** Newest filing of the period: its date, and the link to its EDGAR index. */
  newestFiledAt: string | null;
  newestUrl: string | null;
}

function facts(db: Database.Database, investorId: number, period: string): PeriodFacts | null {
  const p = db
    .prepare("SELECT status, diff_final, completed_via, summary_sent_at, corrected_at, summary_items_json FROM f13_period WHERE investor_id = ? AND period = ?")
    .get(investorId, period) as Record<string, string | number | null> | undefined;
  const inv = db.prepare("SELECT display_name, enabled FROM investor WHERE id = ?").get(investorId) as { display_name: string; enabled: number } | undefined;
  if (!p || !inv) return null;
  const newest = db
    .prepare("SELECT filed_at, doc_url FROM f13_filing WHERE investor_id = ? AND period_of_report = ? AND superseded_by IS NULL ORDER BY filed_at DESC, id DESC LIMIT 1")
    .get(investorId, period) as { filed_at: string; doc_url: string } | undefined;
  return {
    investorName: inv.display_name, enabled: inv.enabled === 1, status: p.status as string | null, diffFinal: p.diff_final === 1,
    completedVia: p.completed_via as string | null, summarySentAt: p.summary_sent_at as string | null, correctedAt: p.corrected_at as string | null,
    itemsJson: p.summary_items_json as string | null, newestFiledAt: newest?.filed_at ?? null, newestUrl: newest?.doc_url ?? null,
  };
}

const parseStored = (json: string | null): SummaryItem[] => {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? (v as SummaryItem[]) : [];
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// Gates

export interface GateResult {
  allowed: boolean;
  /** Every condition that failed (empty when allowed). */
  reasons: string[];
}

export interface GateInput {
  now: Date;
  trigger: NotifyTrigger;
  mock: boolean;
}

function commonReasons(f: PeriodFacts, mode: string, g: GateInput): string[] {
  const out: string[] = [];
  if (g.mock) out.push("checked as a live poll; this stack is mock");
  if (mode === "off") out.push("INVESTOR_13F_SUMMARY_MODE is off");
  if (!f.enabled) out.push("investor is disabled");
  return out;
}

/** Open "13F missing" flags of a period as `13F missing from <filer label>` (several joined). */
function missingFrom(db: Database.Database, investorId: number, period: string): string | null {
  const rows = db
    .prepare(
      `SELECT i.filer_cik, coalesce(f.label, i.filer_cik) AS label FROM f13_filer_issue i
       LEFT JOIN investor_filer f ON f.investor_id = i.investor_id AND f.filer_cik = i.filer_cik
       WHERE i.investor_id = ? AND i.period = ? AND i.kind = '13f_missing' AND i.resolved_at IS NULL ORDER BY i.filer_cik`,
    )
    .all(investorId, period) as { label: string }[];
  return rows.length ? `13F missing from ${rows.map((r) => r.label).join(", ")}` : null;
}

/** Why a period's diff is not final, in words: its own status, or the status of the previous period (with the filer that is missing). */
export function notFinalCause(db: Database.Database, investorId: number, period: string): string {
  const row = (p: string) => db.prepare("SELECT status, expected_filers_json FROM f13_period WHERE investor_id = ? AND period = ?").get(investorId, p) as { status: string | null; expected_filers_json: string | null } | undefined;
  const describePeriod = (p: string, whose: string): string | null => {
    const r = row(p);
    if (!r || r.status === "complete" || r.status === "no_previous") return null;
    const missing = missingFrom(db, investorId, p);
    if (r.status === "waiting") {
      let expected = 0;
      try { expected = (JSON.parse(r.expected_filers_json ?? "[]") as unknown[]).length; } catch { /* unreadable list: no count */ }
      const filed = db.prepare("SELECT count(DISTINCT filer_cik) FROM f13_filing WHERE investor_id = ? AND period_of_report = ? AND applied = 1").pluck().get(investorId, p) as number;
      return `${whose} is waiting${expected ? ` (${filed} of ${expected} filers filed)` : ""}`;
    }
    return `${whose} is ${r.status ?? "unknown"}${missing ? ` (${missing})` : ""}`;
  };
  const own = describePeriod(period, `period ${period}`);
  if (own) return own;
  const prev = previousQuarterEnd(period);
  const before = prev ? describePeriod(prev, `previous period ${prev}`) : null;
  if (before) return before;
  return row(period) ? "the stored diff is provisional" : "no such period";
}

/** May the first summary of this period be queued now? */
export function summaryGate(db: Database.Database, investorId: number, period: string, g: GateInput): GateResult {
  const f = facts(db, investorId, period);
  if (!f) return { allowed: false, reasons: ["no such investor or period"] };
  const mode = loadNotificationConfig(db)?.investor13fSummaryMode ?? "digest";
  const today = g.now.toISOString().slice(0, 10);
  const reasons = commonReasons(f, mode, g);
  if (!FIRST_TRIGGERS.includes(g.trigger)) reasons.push(`trigger '${g.trigger}' cannot send a first summary (only poll or resolution)`);
  if (f.summarySentAt) reasons.push(`already summarized at ${f.summarySentAt}`);
  if (!f.diffFinal) reasons.push(`diff is not final: ${notFinalCause(db, investorId, period)}`);
  if (!f.completedVia || !FIRST_COMPLETED_VIA.includes(f.completedVia)) reasons.push(`period completed via '${f.completedVia ?? "nothing"}', not a live poll or a resolution`);
  if (!f.newestFiledAt) reasons.push("no filing in the period");
  else if (daysBetween(f.newestFiledAt, today) > SUMMARY_MAX_FILING_AGE_DAYS) reasons.push(`newest filing (${f.newestFiledAt}) is older than ${SUMMARY_MAX_FILING_AGE_DAYS} days`);
  if (daysBetween(period, today) > SUMMARY_MAX_QUARTER_AGE_DAYS) reasons.push(`quarter ended more than ${SUMMARY_MAX_QUARTER_AGE_DAYS} days ago`);
  if (summaryItems(db, investorId, period).length === 0) reasons.push("no listed changes (shown on the Investor page only)");
  return { allowed: reasons.length === 0, reasons };
}

/** May a correction of this already-summarized period be queued now? (The item comparison is separate.) */
export function correctionGate(db: Database.Database, investorId: number, period: string, g: GateInput): GateResult {
  const f = facts(db, investorId, period);
  if (!f) return { allowed: false, reasons: ["no such investor or period"] };
  const mode = loadNotificationConfig(db)?.investor13fSummaryMode ?? "digest";
  const today = g.now.toISOString().slice(0, 10);
  const reasons = commonReasons(f, mode, g);
  if (!f.summarySentAt) reasons.push("no summary was sent for this period");
  // Hold, never correct against a provisional diff: the recompute that makes the period final again sends it.
  if (!f.diffFinal) reasons.push(`diff is not final: ${notFinalCause(db, investorId, period)} (held until it is)`);
  let oldest = latestQuarterEnd(today);
  for (let n = 0; n < CORRECTION_QUARTERS; n++) oldest = previousQuarterEnd(oldest) ?? oldest;
  if (period < oldest) reasons.push(`period is older than ${CORRECTION_QUARTERS} quarters`);
  return { allowed: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------------------------------------------------
// Text

const headCounts = (db: Database.Database, investorId: number, period: string): string => {
  const rows = db
    .prepare("SELECT kind, count(*) AS n FROM f13_change WHERE investor_id = ? AND period = ? AND excluded = 0 AND kind IN ('new', 'added', 'trimmed', 'exited') GROUP BY kind")
    .all(investorId, period) as { kind: string; n: number }[];
  const by = new Map(rows.map((r) => [r.kind, r.n]));
  const parts = ["new", "added", "trimmed", "exited"].filter((k) => by.get(k)).map((k) => `${by.get(k)} ${k}`);
  return parts.length ? parts.join(", ") : "no position changes";
};

const totalChanged = (db: Database.Database, investorId: number, period: string): number =>
  db
    .prepare("SELECT count(*) FROM f13_change WHERE investor_id = ? AND period = ? AND excluded = 0 AND kind IN ('new', 'added', 'trimmed', 'exited')")
    .pluck()
    .get(investorId, period) as number;

export interface BuiltMessage extends Alert {
  /** What this message lists, to store as `summary_items_json`. */
  items: SummaryItem[];
}

/** "As of <period>, filed <base report date>[, amended <newest NEW HOLDINGS date>]." like the Investor page. */
const asOf = (db: Database.Database, investorId: number, period: string, fallback: string | null) => {
  const d = reportDates(db, investorId, period);
  const filed = d.filedAt ?? fallback;
  return `As of ${period}${filed ? `, filed ${filed}` : ""}${d.amendedAt ? `, amended ${d.amendedAt}` : ""}. ${DISCLAIMER}`;
};

/** Fit lines under the Pushover body limit: as many as fit (largest first), then the "+N smaller changes" line and the footer. */
function fitBody(lines: string[], extra: number, footer: string, more: (n: number) => string): string {
  for (let k = lines.length; k >= 0; k--) {
    const n = extra + (lines.length - k);
    const body = [...lines.slice(0, k), ...(n > 0 ? [more(n)] : []), footer].join("\n");
    if (body.length <= LIMITS.message) return body;
  }
  return clip(footer, LIMITS.message);
}

/** The first summary of a period: title, body and URL exactly as they would be sent. Reads `f13_change`; sends nothing. */
export function buildSummary(db: Database.Database, investorId: number, period: string, hint: PortfolioHint = "off"): BuiltMessage | null {
  const f = facts(db, investorId, period);
  if (!f) return null;
  const items = summaryItems(db, investorId, period).sort(byWeight);
  const listedChanges = items.filter((i) => i.kind !== "unchanged").length;
  const smaller = Math.max(0, totalChanged(db, investorId, period) - listedChanges);
  const title = clip(`${f.investorName} · 13F ${quarterLabel(period)} · ${headCounts(db, investorId, period)}`, LIMITS.title);
  const body = fitBody(items.map((i) => line(db, i, hint)), smaller, asOf(db, investorId, period, f.newestFiledAt), (n) => `+${n} smaller changes on the Investor page`);
  return { title, body, url: clip(f.newestUrl ?? "", LIMITS.url) || null, priority: 0, items: items.map(toStored) };
}

/** What differs between what was sent and what is now (by cusip): kind, shares change or shares change %. Never `version`. */
export function diffItems(sent: SummaryItem[], now: SummaryItem[]): { cusip: string; name: string; ticker: string | null; before: SummaryItem | null; after: SummaryItem | null }[] {
  const was = new Map(sent.map((i) => [i.cusip, i]));
  const is = new Map(now.map((i) => [i.cusip, i]));
  const same = (a: SummaryItem, b: SummaryItem) => a.kind === b.kind && a.sharesChange === b.sharesChange && a.sharesChangePct === b.sharesChangePct;
  const out = [];
  for (const cusip of [...new Set([...was.keys(), ...is.keys()])].sort()) {
    const a = was.get(cusip) ?? null;
    const b = is.get(cusip) ?? null;
    if (a && b && same(a, b)) continue;
    out.push({ cusip, name: (b ?? a)!.name, ticker: (b ?? a)!.ticker, before: a, after: b });
  }
  return out;
}

/** The correction of a summarized period: only the changed lines, old → new. Null when nothing differs. */
export function buildCorrection(db: Database.Database, investorId: number, period: string, cause: NotifyContext["cause"] = undefined): BuiltMessage | null {
  const f = facts(db, investorId, period);
  if (!f) return null;
  const now = summaryItems(db, investorId, period).map(toStored);
  const changed = diffItems(parseStored(f.itemsJson), now);
  if (changed.length === 0) return null;
  const when = cause?.filedAt ? (cause.period && cause.period !== period ? `after ${quarterLabel(cause.period)} amendment filed ${cause.filedAt}` : `amendment filed ${cause.filedAt}`) : null;
  const title = clip(`${f.investorName} · 13F ${quarterLabel(period)} · corrected${when ? ` (${when})` : ""}`, LIMITS.title);
  const lines = changed
    .sort((x, y) => x.cusip.localeCompare(y.cusip))
    .map((c) => `${c.ticker ?? clip(c.name, 30)}: ${c.before ? describe(c.before) : "not listed"} → ${c.after ? describe(c.after) : "not listed"}`);
  const body = fitBody(lines, 0, asOf(db, investorId, period, f.newestFiledAt), (n) => `+${n} more changed lines on the Investor page`);
  return { title, body, url: clip(f.newestUrl ?? "", LIMITS.url) || null, priority: 0, items: now };
}

// ---------------------------------------------------------------------------------------------------------------------
// Queue

const shortHash = (items: SummaryItem[]): string => createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 12);

const insertRow = (db: Database.Database, key: string, alert: Alert, digest: boolean, investorId: number, period: string, now: Date): boolean =>
  db
    .prepare(
      `INSERT OR IGNORE INTO notification_log (kind, dedup_key, status, priority, digest, payload_json, created_at, f13_investor_id, f13_period)
       VALUES ('f13', ?, 'held', 0, ?, ?, ?, ?, ?)`,
    )
    .run(key, +digest, JSON.stringify({ title: alert.title, body: alert.body, url: alert.url, priority: alert.priority }), now.toISOString(), investorId, period).changes === 1;

/**
 * Queue what is due for the given periods of one investor (default: all stored periods, oldest first): a first summary where
 * the gate allows, a correction where an already-summarized period's listed items differ from what was sent. Rows are
 * `held`; the process holding the scheduler lock sends them. Idempotent. Returns the number of rows queued.
 * Dedup: (investor, period) for a summary; (investor, period, amendment accession | resolution id | item-set hash) for a correction.
 */
export function queueF13Notifications(db: Database.Database, investorId: number, ctx: NotifyContext, now: Date, periods?: string[]): number {
  if (ctx.mock) return 0;
  const config = loadNotificationConfig(db);
  const mode = config?.investor13fSummaryMode ?? "digest";
  if (mode === "off") return 0;
  const hint = (config?.portfolioHint ?? "off") as PortfolioHint;
  const targets = periods ?? (db.prepare("SELECT period FROM f13_period WHERE investor_id = ? ORDER BY period").pluck().all(investorId) as string[]);
  let queued = 0;
  for (const period of [...new Set(targets)].sort()) {
    const f = facts(db, investorId, period);
    if (!f) continue;
    const input: GateInput = { now, trigger: ctx.trigger, mock: ctx.mock };
    if (!f.summarySentAt) {
      if (!summaryGate(db, investorId, period, input).allowed) continue;
      const built = buildSummary(db, investorId, period, hint);
      if (!built || !insertRow(db, `f13:sum:${investorId}:${period}`, built, mode === "digest", investorId, period, now)) continue;
      db.prepare("UPDATE f13_period SET summary_sent_at = ?, summary_items_json = ? WHERE investor_id = ? AND period = ?").run(now.toISOString(), JSON.stringify(built.items), investorId, period);
      queued++;
      continue;
    }
    if (!correctionGate(db, investorId, period, input).allowed) continue;
    const built = buildCorrection(db, investorId, period, ctx.cause);
    if (!built) continue;
    const id = ctx.cause?.accession ?? ctx.cause?.id ?? `set:${shortHash(built.items)}`;
    if (!insertRow(db, `f13:corr:${investorId}:${period}:${id}`, built, mode === "digest", investorId, period, now)) continue;
    db.prepare("UPDATE f13_period SET corrected_at = ?, summary_items_json = ? WHERE investor_id = ? AND period = ?").run(now.toISOString(), JSON.stringify(built.items), investorId, period);
    queued++;
  }
  return queued;
}

/** The context for a caller outside the poller (an admin action): mock unless `DATA_MODE=live`, so the sample stack and tests never queue. */
export const notifyContext = (trigger: NotifyTrigger, cause?: NotifyContext["cause"]): NotifyContext => ({ mock: process.env.DATA_MODE !== "live", trigger, cause });

/** After a pin, CUSIP confirmation or exclusion change: trigger `refresh`, which can only correct a summary that was already sent. */
export function queueRefresh(db: Database.Database, investorIds: number[], now: Date): number {
  let n = 0;
  for (const id of new Set(investorIds)) n += queueF13Notifications(db, id, notifyContext("refresh"), now);
  return n;
}

/** The investors that hold a position under one of these 6-character CUSIPs. */
export function investorsHoldingCusip6(db: Database.Database, cusip6s: string[]): number[] {
  const q = db.prepare("SELECT DISTINCT investor_id FROM f13_position WHERE cusip6 = ?").pluck();
  return [...new Set(cusip6s.flatMap((c) => q.all(c) as number[]))].sort((a, b) => a - b);
}

/** The periods an evaluation after a change to `period` covers: the period and the quarter after it (its diff is against this one). */
export const affectedPeriods = (period: string): string[] => [period, nextQuarterEnd(period)].filter((p): p is string => p !== null);
