import Link from "next/link";
import { Badge } from "@/components/badge";
import { CHIP_LABEL, changeWords, pctWords, shareMove, sharesMove, statusLine, usdWords } from "@/lib/f13-words";
import { quarterLabel } from "@/lib/investors/f13-summary";
import { ITEMS_LIMIT, chipCount, type ChangeItemView, type PageChanges } from "@/lib/queries/f13-changes";
import { TABLE_HEAD } from "@/components/styles";

const CHIPS = ["new", "added", "trimmed", "exited", "unchanged", "not_reported", "all"] as const;

const href = (slug: string, period: string, chip: string) => `/investors/${slug}?period=${period}${chip === "all" ? "" : `&kind=${chip}`}#f13-changes`;

function Note({ i }: { i: ChangeItemView }) {
  const parts = [i.splitRatio ? `split-adjusted ${i.splitRatio}` : null, i.note, i.amended ? "amended" : null].filter(Boolean);
  return (
    <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {i.excluded && <Badge tone="warn">Excluded</Badge>}
      {parts.join("; ")}
    </span>
  );
}

/**
 * "Changes in Q3 2026 vs Q2 2026": the quarter-over-quarter table of one investor (plan 9.1). The period defaults to the newest one that
 * has a diff, which may be newer than the holdings below it; the heading says so. Past positions from public filings, not advice.
 */
export function F13ChangesCard({ slug, data, holdingsPeriod, notFinal }: { slug: string; data: PageChanges; holdingsPeriod: string | null; notFinal: string | null }) {
  const prev = data.previousPeriod;
  const chips = CHIPS.filter((c) => c !== "not_reported" || data.counts.notReported > 0);
  return (
    <section id="f13-changes" data-testid="f13-changes" className="space-y-1">
      <h2 className="font-semibold">
        Changes in {quarterLabel(data.period)}{prev ? ` vs ${quarterLabel(prev)}` : ""}
        {!data.final && <span data-testid="f13-not-final" title={notFinal ?? undefined} className="ml-2"><Badge tone="warn">not final</Badge></span>}
        {holdingsPeriod && holdingsPeriod !== data.period && (
          <span className="ml-2 text-xs font-normal text-muted-foreground">newer than the holdings below (as of {holdingsPeriod})</span>
        )}
      </h2>
      <p data-testid="f13-status-line" className="text-xs text-muted-foreground">
        {statusLine(data.view)}
        {!data.final && notFinal && <span> · not final: {notFinal}</span>}
        {data.summarySentAt && <span data-testid="f13-summary-sent"> · summary sent {data.summarySentAt.slice(0, 10)}</span>}
        {data.correctedAt && <span data-testid="f13-corrected"> · corrected {data.correctedAt.slice(0, 10)}</span>}
        {data.amendedAt && <span> · amended {data.amendedAt}</span>}
      </p>
      {data.valueUnitsFlags.length > 0 && (
        <p data-testid="f13-value-units" className="text-xs text-warning">
          Values in {data.valueUnitsFlags.map((f) => f.label).join(", ")} look reported in thousands this quarter: splits are not detected, the diff is on shares only.
        </p>
      )}
      {data.periods.length > 1 && (
        <p data-testid="period-picker" className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground">Quarter</span>
          {data.periods.map((p) => (
            <Link key={p} href={href(slug, p, data.chip)} aria-current={p === data.period ? "true" : undefined} className={p === data.period ? "font-semibold underline" : "text-muted-foreground hover:underline"}>
              {quarterLabel(p)}
            </Link>
          ))}
        </p>
      )}
      <p className="flex flex-wrap gap-2 text-xs" data-testid="change-chips">
        {chips.map((c) => (
          <Link
            key={c}
            href={href(slug, data.period, c)}
            data-testid={`change-chip-${c}`}
            aria-current={c === data.chip ? "true" : undefined}
            className={`rounded border px-2 py-0.5 ${c === data.chip ? "border-foreground font-semibold" : "border-border text-muted-foreground hover:underline"}`}
          >
            {CHIP_LABEL[c]} {chipCount(data.counts, c)}
          </Link>
        ))}
      </p>
      <table className="w-full text-sm">
        <thead className={TABLE_HEAD}>
          <tr>
            <th className="pr-3">Company</th><th className="pr-3">Change</th><th className="pr-3 text-right">Shares</th><th className="pr-3 text-right">Change %</th>
            <th className="pr-3 text-right">Value now</th><th className="pr-3 text-right">% of portfolio</th><th>Note</th>
          </tr>
        </thead>
        <tbody>
          {data.items.map((i) => (
            <tr key={i.cusip} data-testid="change-row" data-kind={i.kind} className={`border-t border-border ${i.kind === "not_reported" ? "text-muted-foreground" : ""}`}>
              <td className="pr-3">
                <span className="flex flex-wrap items-center gap-1">
                  {i.ticker ? <Link href={`/ticker/${i.ticker}`} className="font-semibold hover:underline">{i.ticker}</Link> : <span className="text-xs text-muted-foreground">(unresolved)</span>}
                  <span className="text-muted-foreground">{i.name}</span>
                </span>
              </td>
              <td className="pr-3">{changeWords(i)}</td>
              <td className="pr-3 text-right font-mono">{sharesMove(i.sharesPrev, i.sharesNow)}</td>
              <td className="pr-3 text-right font-mono">{i.sharesChangePct === null ? "—" : pctWords(i.sharesChangePct)}</td>
              <td className="pr-3 text-right font-mono">{usdWords(i.valueUsdNow)}</td>
              <td className="pr-3 text-right font-mono">{shareMove(i.pctOfPortfolioPrev, i.pctOfPortfolioNow)}</td>
              <td><Note i={i} /></td>
            </tr>
          ))}
          {data.items.length === 0 && (
            <tr><td colSpan={7} className="py-1 text-muted-foreground">{data.matching === 0 && data.chip !== "all" ? `No ${CHIP_LABEL[data.chip].toLowerCase()} positions.` : "No changes."}</td></tr>
          )}
        </tbody>
      </table>
      {data.matching > ITEMS_LIMIT && <p className="text-xs text-muted-foreground">Showing {ITEMS_LIMIT} of {data.matching}, largest first.</p>}
      <p className="text-xs text-muted-foreground">
        Summed across the investor&apos;s filers with amendments merged; kinds come from shares, not value. A 13F is a past position up to 45 days old, not a recommendation.
      </p>
    </section>
  );
}
