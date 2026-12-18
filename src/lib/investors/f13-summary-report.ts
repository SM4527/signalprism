import type Database from "better-sqlite3";
import { LIMITS, type PortfolioHint } from "../notify/format.ts";
import { loadNotificationConfig } from "../queries/rules.ts";
import { buildCorrection, buildSummary, correctionGate, summaryGate } from "./f13-summary.ts";

export class SummaryReportError extends Error {}

/**
 * What `npm run f13:summary` prints: the exact title, body and URL a stored period's summary would have, and whether the gate would
 * allow it now (as a live poll) and why not. Reads only: it imports the text builders and gates, never the queue writer, so there is
 * nothing here that could send or queue a notification.
 */
export function summaryReport(db: Database.Database, slug: string, period: string, now: Date, mock: boolean): string[] {
  const inv = db.prepare("SELECT id FROM investor WHERE slug = ?").pluck().get(slug) as number | undefined;
  if (inv === undefined) throw new SummaryReportError(`unknown investor: ${slug}`);
  const stored = db.prepare("SELECT period FROM f13_period WHERE investor_id = ? ORDER BY period DESC").pluck().all(inv) as string[];
  if (!stored.includes(period)) throw new SummaryReportError(`period not on file: ${period} (on file: ${stored.join(", ") || "none"})`);
  const hint = (loadNotificationConfig(db)?.portfolioHint ?? "off") as PortfolioHint;
  const mode = loadNotificationConfig(db)?.investor13fSummaryMode ?? "digest";
  const out: string[] = [`f13:summary ${slug} ${period} (read only: nothing is sent or queued)`, ""];

  const built = buildSummary(db, inv, period, hint);
  if (!built || built.items.length === 0) {
    out.push("No listed changes for this period (it has no diff, or nothing qualifies): there would be no summary.");
  } else {
    out.push(`Title: ${built.title}`, `URL:   ${built.url ?? "(none)"}`, "Body:", ...built.body.split("\n").map((l) => `  ${l}`), "");
    out.push(`Lengths: title ${built.title.length}/${LIMITS.title}, body ${built.body.length}/${LIMITS.message}, url ${(built.url ?? "").length}/${LIMITS.url}; ${built.items.length} listed items`);
  }
  const gate = summaryGate(db, inv, period, { now, trigger: "poll", mock });
  out.push("", `Mode: ${mode} (INVESTOR_13F_SUMMARY_MODE; portfolio hint ${hint})`);
  const sent = db.prepare("SELECT summary_sent_at, corrected_at FROM f13_period WHERE investor_id = ? AND period = ?").get(inv, period) as { summary_sent_at: string | null; corrected_at: string | null };
  if (sent.summary_sent_at) {
    out.push(`A summary was already queued at ${sent.summary_sent_at}${sent.corrected_at ? `; last correction at ${sent.corrected_at}` : ""}.`);
    const corr = buildCorrection(db, inv, period);
    const cg = correctionGate(db, inv, period, { now, trigger: "poll", mock });
    out.push(corr ? `A correction would be due: ${cg.allowed ? "gate allows it" : `held (${cg.reasons.join("; ")})`}` : "No correction due: the listed items match what was sent.");
    if (corr) out.push(`  Title: ${corr.title}`, ...corr.body.split("\n").map((l) => `  ${l}`));
  } else {
    out.push(`Gate (as a live poll ${mock ? "outside mock mode" : "now"}, mock=${mock}): ${gate.allowed ? "WOULD SEND" : "would NOT send"}`);
    for (const r of gate.reasons) out.push(`  - ${r}`);
  }
  return out;
}
