import Link from "next/link";
import { notFound } from "next/navigation";
import { BigInvestorsCard } from "@/components/big-investors-card";
import { SecLink } from "@/components/sec-link";
import { SourceChips } from "@/components/source-chips";
import { TickerEsppGroup, TickerSignal } from "@/components/ticker-signal";
import { PlanPurchaseNotice, ValuationCard } from "@/components/valuation-card";
import { loadConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { pickPriceTicker } from "@/lib/enrich/price-ticker";
import { formatPrice, formatEt, formatShares, formatSignalCount, formatUsd } from "@/lib/format";
import { adsTags } from "@/lib/queries/ads";
import { issuerChangesBySlug } from "@/lib/queries/f13-changes";
import { investorsForIssuer } from "@/lib/queries/investors";
import { resolveCompany, resolveUntracked } from "@/lib/queries/companies";
import { groupEspp } from "@/lib/queries/plan-groups";
import { groupAudit } from "@/lib/queries/audit";
import { clustersForIssuer } from "@/lib/queries/rules";
import { auditLines, signalsForIssuer } from "@/lib/queries/signals";
import { insiderKeys } from "@/lib/signals/clusters";
import { monthsBefore } from "@/lib/signals/dates";
import { loadIssuerRows } from "@/lib/signals/issuer-rows";

export const dynamic = "force-dynamic";

/** The listed ticker, with the stored one beside it when they differ. */
function TickerHeading({ shown, stored }: { shown: string; stored: string }) {
  return (
    <>
      <h1 className="text-xl font-semibold">{shown}</h1>
      {shown !== stored && <span className="text-xs text-muted-foreground" data-testid="also-ticker">also {stored}</span>}
    </>
  );
}

export default async function TickerPage({ params, searchParams }: PageProps<"/ticker/[ticker]">) {
  const { ticker } = await params;
  const showAll = (await searchParams).all === "1";
  const config = loadConfig();
  const db = getDb(config.DB_PATH);
  const company = resolveCompany(db, ticker);
  if (!company) {
    // Not on the watch list: still show the followed investors that hold it (13F or stake), else 404 as before.
    const issuer = resolveUntracked(db, ticker);
    const held = issuer ? investorsForIssuer(db, issuer.cik).filter((e) => e.stake !== null || e.f13 !== null).map((e) => ({ ...e, trades: [] })) : [];
    if (!issuer || held.length === 0) notFound();
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-baseline gap-3">
          <TickerHeading shown={pickPriceTicker(db, issuer.cik, issuer.ticker) ?? issuer.ticker} stored={issuer.ticker} />
          <span className="text-muted-foreground">{issuer.name}</span>
        </div>
        <p data-testid="not-on-watchlist" className="text-sm text-muted-foreground">
          Not on your watch list: no insider signals are tracked here. Big investors that hold it are shown below.
        </p>
        <BigInvestorsCard entries={held} changes={issuerChangesBySlug(db, held.map((e) => e.slug), issuer.cik)} />
      </div>
    );
  }
  const signals = signalsForIssuer(db, company.cik);
  // Insiders are counted the way clusters count them: joint filers once.
  const rows = loadIssuerRows(db, company.cik);
  const keyOf = insiderKeys(rows);
  const persons = new Map(rows.map((r) => [r.id, keyOf(r)]));
  const items = groupEspp(signals, (s) => persons.get(s.id)!);
  const ads = adsTags(db, company.cik);
  const clusters = clustersForIssuer(db, company.cik);
  const bigInvestors = investorsForIssuer(db, company.cik);
  // The newest signal that has a snapshot: its valuation is the one shown.
  const valued = signals.find((s) => s.enrichment !== null);
  const allGroups = groupAudit(auditLines(db, company.cik));
  const cutoff = monthsBefore(formatEt(new Date().toISOString()).slice(0, 10), 12);
  const audit = showAll ? allGroups : allGroups.filter((g) => g.filedAt >= cutoff);
  const hidden = allGroups.length - audit.length;

  return (
    <div className="space-y-6">
      <header className="flex items-center gap-3">
        <TickerHeading shown={company.displayTicker} stored={company.ticker} />
        <span className="text-muted-foreground">{company.name}</span>
        <SourceChips c={company} />
      </header>

      {signals[0]?.planKind && signals[0].enrichment === null && <PlanPurchaseNotice />}

      {valued?.enrichment && (
        <div className="space-y-1">
          <ValuationCard e={valued.enrichment} sample={config.DATA_MODE === "mock"} windowDays={config.ENRICH_PRICE_WINDOW_DAYS} signalTicker={company.displayTicker} />
          <p className="text-xs text-muted-foreground">
            Snapshot taken for the signal filed {valued.filedAt} ({valued.ownerNames.join(", ")}).
          </p>
        </div>
      )}

      <BigInvestorsCard entries={bigInvestors} changes={issuerChangesBySlug(db, bigInvestors.map((e) => e.slug), company.cik)} />

      {clusters.length > 0 && (
        <section>
          <h2 className="mb-1 font-semibold">Clusters</h2>
          <ul className="text-sm">
            {clusters.map((c) => (
              <li key={c.windowStart} data-testid="cluster">
                {c.insiderCount} insiders, {formatUsd(c.totalValue)}, {c.windowStart} to {c.windowEnd}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2 className="mb-1 font-semibold" data-testid="signals-heading">{formatSignalCount(signals.length, signals.filter((s) => s.planKind).length)}</h2>
        {signals.length === 0 && <p className="text-sm text-muted-foreground">No signals.</p>}
        <ul className="space-y-2">
          {items.map((item) =>
            "group" in item ? (
              <TickerEsppGroup key={item.group.month} group={item.group} ads={ads} />
            ) : (
              <TickerSignal key={item.signal.id} s={item.signal} ads={ads.get(item.signal.filingId)} />
            ),
          )}
        </ul>
      </section>

      <section>
        <h2 className="mb-1 font-semibold">Not alerted: stored lines ({audit.length} filings)</h2>
        {audit.length === 0 && <p className="text-sm text-muted-foreground">None.</p>}
        <div className="text-sm">
          {audit.map((g) => (
            <details key={`${g.accession}|${g.ownerName}`} data-testid="audit-group" className="border-t border-border py-1">
              <summary className="flex cursor-pointer flex-wrap items-center gap-x-4">
                <span className="font-mono">{g.filedAt}</span>
                <span>{g.ownerName}</span>
                <span className="font-mono">{g.codes.join(", ") || "-"}</span>
                <span className="font-mono">{g.totalShares ? `${formatShares(g.totalShares)} sh` : ""}</span>
                <span className="font-mono">{g.avgPrice ? `avg ${formatPrice(g.avgPrice)}` : ""}</span>
                <span className="text-muted-foreground">{g.reasons.join("; ")}</span>
                <SecLink issuerCik={company.cik} accession={g.accession} />
              </summary>
              <table className="mt-1 ml-4 text-xs">
                <tbody>
                  {g.lines.map((l, i) => (
                    <tr key={i} data-testid="audit-line">
                      <td className="pr-3 font-mono">{l.code}</td>
                      <td className="pr-3">{l.securityTitle}</td>
                      <td className="pr-3 font-mono">{l.txnDate}</td>
                      <td className="pr-3 text-right font-mono">{l.shares ? formatShares(l.shares) : ""}</td>
                      <td className="pr-3 text-right font-mono">{l.price ?? ""}</td>
                      <td className="text-muted-foreground">{l.why}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ))}
        </div>
        {hidden > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            Showing the last 12 months; {hidden} older {hidden === 1 ? "filing" : "filings"} hidden.{" "}
            <Link href={`/ticker/${company.ticker}?all=1`} className="text-link hover:underline">Show all</Link>
          </p>
        )}
        {showAll && allGroups.length > 0 && (
          <p className="mt-2 text-xs"><Link href={`/ticker/${company.ticker}`} className="text-link hover:underline">Last 12 months only</Link></p>
        )}
      </section>
    </div>
  );
}
