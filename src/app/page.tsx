import { cookies } from "next/headers";
import Link from "next/link";
import { Fragment } from "react";
import { SignalBadges } from "@/components/badge";
import { ColumnToggle } from "@/components/column-toggle";
import { ScoreBreakdown } from "@/components/score-breakdown";
import { SecLink } from "@/components/sec-link";
import { COLUMNS_COOKIE, parseColumns } from "@/lib/columns";
import { loadConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { fmtRatio, fmtSignedPct, reasonOf } from "@/lib/enrich/display";
import { displayTickers } from "@/lib/enrich/price-ticker";
import { ReturnCell } from "@/components/return-cell";
import { benchmarkName } from "@/lib/returns/view";
import { displayTitle, formatPrice, formatEt, formatIncreaseTable, roleLabel, formatShares, formatUsd } from "@/lib/format";
import { MAX_ROWS, listSignals, parseFilters } from "@/lib/queries/signals";
import { ROLES } from "@/lib/sec/roles";
import { TABLE_HEAD } from "@/components/styles";

export const dynamic = "force-dynamic";

const DAYS = [7, 30, 90, 365];
const field = "rounded border border-border bg-background px-2 py-1 text-sm";

export default async function SignalsPage({ searchParams }: PageProps<"/">) {
  const filters = parseFilters(await searchParams);
  const today = formatEt(new Date().toISOString()).slice(0, 10);
  const db = getDb(loadConfig().DB_PATH);
  const rows = listSignals(db, filters, today);
  const shown = displayTickers(db, rows.map((r) => ({ cik: r.issuerCik, ticker: r.ticker })));
  const cols = parseColumns((await cookies()).get(COLUMNS_COOKIE)?.value);
  const showPe = cols.includes("pe");
  const showPeBuy = cols.includes("pebuy");
  const showDma = cols.includes("dma");
  const showR30 = cols.includes("r30");
  const showR90 = cols.includes("r90");
  const bench = benchmarkName(rows, loadConfig().RETURN_BENCHMARK);
  const span = 9 + +showPe + +showPeBuy + +showDma + +showR30 + +showR90;

  return (
    <div className="space-y-3">
      <h1 className="text-xl font-semibold">Signals</h1>
      <form className="flex flex-wrap items-center gap-3 text-sm" aria-label="Filters">
        <label className="flex items-center gap-1">
          Filed in last
          <select name="days" defaultValue={filters.days} className={field}>
            {DAYS.map((d) => (
              <option key={d} value={d}>{d} days</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          Min score
          <input name="min" type="number" min={0} defaultValue={filters.minScore} className={`${field} w-16`} />
        </label>
        <label className="flex items-center gap-1">
          Role
          <select name="role" defaultValue={filters.role ?? ""} className={field}>
            <option value="">All</option>
            {ROLES.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          Source
          <select name="source" defaultValue={filters.sources} className={field} aria-label="Source">
            <option value="watchlist">Watch list</option>
            <option value="investor">Investors</option>
            <option value="all">All</option>
          </select>
        </label>
        <label className="flex items-center gap-1">
          Sort
          <select name="sort" defaultValue={filters.sort} className={field}>
            <option value="filed">Newest filed</option>
            <option value="score">Score</option>
          </select>
        </label>
        <label className="flex items-center gap-1">
          <input name="held" type="checkbox" value="1" defaultChecked={filters.heldOnly} /> Held now
        </label>
        <label className="flex items-center gap-1">
          {filters.sources === "watchlist" ? (
            <>
              <input name="watched" type="hidden" value="0" />
              <input name="watched" type="checkbox" value="1" defaultChecked={filters.watchedOnly} /> Watched only
            </>
          ) : (
            <span title="Applies to the watch-list source only; it is ignored for Investors and All" data-testid="watched-disabled">
              {/* Disabled boxes are not submitted: keep the setting so it is still there when Source goes back to the watch list. */}
              <input name="watched" type="hidden" value={filters.watchedOnly ? "1" : "0"} />
              <input type="checkbox" disabled defaultChecked={filters.watchedOnly} aria-label="Watched only" /> Watched only
            </span>
          )}
        </label>
        <label className="flex items-center gap-1">
          <input name="rule" type="checkbox" value="1" defaultChecked={filters.matchesRule} /> Matches default rule
        </label>
        <label className="flex items-center gap-1">
          {/* Sent first, so an unchecked box still submits hideplan=0 and the default (on) is not reapplied. */}
          <input name="hideplan" type="hidden" value="0" />
          <input name="hideplan" type="checkbox" value="1" defaultChecked={filters.hidePlan} /> Hide plan buys
        </label>
        <label className="flex items-center gap-1">
          <input name="rt" type="checkbox" value="1" defaultChecked={!filters.hideRoundTrips} /> Show round trips
        </label>
        <button type="submit" className="rounded bg-secondary px-3 py-1 text-secondary-foreground">Apply</button>
      </form>

      <ColumnToggle initial={cols} benchmark={bench} />

      <p className="text-xs text-muted-foreground">
        {rows.length} signal{rows.length === 1 ? "" : "s"} (max {MAX_ROWS})
      </p>

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No signals match.</p>
      ) : (
        <table className="w-full text-sm" data-testid="signals-table">
          <thead className={TABLE_HEAD}>
            <tr>
              <th className="py-1 pr-3">Score</th>
              <th className="pr-3">Ticker</th>
              <th className="pr-3">Insider</th>
              <th className="pr-3">Role</th>
              <th className="pr-3 text-right">Value</th>
              <th className="pr-3 text-right">Increase</th>
              {showPe && <th className="pr-3 text-right" title="Latest close over trailing-12-month EPS (approx)">P/E (now)</th>}
              {showPeBuy && <th className="pr-3 text-right" title="Price the insider paid ÷ trailing EPS">P/E (buy)</th>}
              {showDma && <th className="pr-3 text-right" title="Latest close vs 200-day average">vs 200-DMA</th>}
              {showR30 && <th className="pr-3 text-right" title={`Price return 30 days after the first close following the filing, minus ${bench}'s, in percentage points`}>30d vs {bench}</th>}
              {showR90 && <th className="pr-3 text-right" title={`Price return 90 days after the first close following the filing, minus ${bench}'s, in percentage points`}>90d vs {bench}</th>}
              <th className="pr-3">Bought</th>
              <th className="pr-3">Filed</th>
              <th className="pr-3">Badges</th>
              <th>Filing</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <Fragment key={s.id}>
                <tr data-testid="signal-row" className="border-t border-border align-top">
                  <td className="py-1 pr-3 font-mono font-semibold">
                    {s.score}
                    {s.matchesRule && <span title="Matches the default rule" className="ml-1 text-success">&#10003;</span>}
                  </td>
                  <td className="pr-3 font-semibold">
                    {s.ticker ? <Link href={`/ticker/${shown.get(s.issuerCik)}`} className="hover:underline">{shown.get(s.issuerCik)}</Link> : s.issuerCik}
                  </td>
                  <td className="pr-3" title={s.titleRaw ? displayTitle(s.titleRaw, s.role) : undefined}>{s.ownerNames.join(", ")}</td>
                  <td className="pr-3">{roleLabel(s.role)}</td>
                  <td className="pr-3 text-right font-mono" title={`${formatShares(s.shares)} sh at ${formatPrice(s.avgPrice)}`}>
                    {formatUsd(s.value)}
                  </td>
                  <td className="pr-3 text-right font-mono">{formatIncreaseTable(s.pctIncrease, s.newPosition, s.roundTrip)}</td>
                  {showPe && (
                    <td className="pr-3 text-right font-mono" data-testid="col-pe" title={s.enrichment ? reasonOf(s.enrichment, "pe_ttm") ?? undefined : "not enriched"}>
                      {s.enrichment ? fmtRatio(s.enrichment.peTtm, reasonOf(s.enrichment, "pe_ttm")) : "—"}
                    </td>
                  )}
                  {showPeBuy && (
                    <td className="pr-3 text-right font-mono" data-testid="col-pebuy" title={s.enrichment ? reasonOf(s.enrichment, "pe_at_insider_price") ?? undefined : s.planKind ? "plan purchase: valuation not computed" : "not enriched"}>
                      {s.enrichment ? fmtRatio(s.enrichment.peAtInsiderPrice, reasonOf(s.enrichment, "pe_at_insider_price")) : "—"}
                    </td>
                  )}
                  {showDma && (
                    <td className="pr-3 text-right font-mono" data-testid="col-dma" title={s.enrichment ? reasonOf(s.enrichment, "pct_vs_dma") ?? undefined : "not enriched"}>
                      {s.enrichment ? fmtSignedPct(s.enrichment.pctVsDma) : "—"}
                    </td>
                  )}
                  {showR30 && <ReturnCell s={s} days={30} testId="col-ret30" />}
                  {showR90 && <ReturnCell s={s} days={90} testId="col-ret90" />}
                  <td className="pr-3 font-mono">{s.txnDate}</td>
                  <td className="pr-3 font-mono">{formatEt(s.filedAt)}</td>
                  <td className="pr-3"><SignalBadges s={s} /></td>
                  <td><SecLink issuerCik={s.issuerCik} accession={s.accession} /></td>
                </tr>
                <tr>
                  <td />
                  <td colSpan={span - 1} className="pb-1"><ScoreBreakdown score={s.score} parts={s.parts} roundTrip={s.roundTrip} /></td>
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
