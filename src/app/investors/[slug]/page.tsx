import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/badge";
import { loadConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { F13ChangesCard } from "@/components/f13-changes-card";
import { grouped, usdWords as usdText } from "@/lib/f13-words";
import { reportDates } from "@/lib/investors/f13-report";
import { notFinalCause } from "@/lib/investors/f13-summary";
import { f13ParseWarnings, optionRows, pageChanges } from "@/lib/queries/f13-changes";
import { getInvestor, type IssuerRef } from "@/lib/queries/investors";

export const dynamic = "force-dynamic";

const usd = (v: string) => `$${Number(v).toLocaleString("en-US")}`;
const pct = (v: string | null) => (v === null ? "—" : `${Number(v).toFixed(2)}%`);

function Issuer({ i, excluded }: { i: IssuerRef; excluded: boolean }) {
  return (
    <span className="flex flex-wrap items-center gap-1">
      {i.ticker && i.cik ? <Link href={`/ticker/${i.ticker}`} className="font-semibold hover:underline">{i.ticker}</Link> : <span className="font-semibold text-muted-foreground">{i.ticker ?? "(unresolved)"}</span>}
      <span className="text-muted-foreground">{i.name}</span>
      {i.onWatchlist && <Badge tone="info">On your list</Badge>}
      {i.heldVia === "direct" && <Badge tone="info">Held: directly</Badge>}
      {i.heldVia === "funds" && <Badge tone="info">Held: via funds</Badge>}
      {excluded && <Badge tone="warn">Excluded</Badge>}
    </span>
  );
}

export default async function InvestorPage({ params, searchParams }: PageProps<"/investors/[slug]">) {
  const { slug } = await params;
  const { period, kind } = await searchParams;
  const db = getDb(loadConfig().DB_PATH);
  const d = getInvestor(db, slug);
  if (!d) notFound();
  const changes = pageChanges(db, d.id, period, kind);
  const notFinal = changes && !changes.final ? notFinalCause(db, d.id, changes.period) : null;
  const options = d.f13 ? optionRows(db, d.id) : [];
  const warnings = f13ParseWarnings(db, d.id, 5);
  const amended = d.f13 ? reportDates(db, d.id, d.f13.period).amendedAt : null;
  return (
    <div className="space-y-5">
      <div>
        <Link href="/investors" className="text-xs text-muted-foreground hover:underline">← Investors</Link>
        <h1 className="text-xl font-semibold">{d.displayName} {!d.enabled && <Badge tone="muted">disabled</Badge>}</h1>
        <p className="text-xs text-muted-foreground">{d.style} · {d.filers.map((f) => `${f.cik}${f.label ? ` ${f.label}` : ""}`).join(" · ")}</p>
      </div>

      <section data-testid="stakes">
        <h2 className="mb-1 font-semibold">Stakes (13D / 13G)</h2>
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr><th className="pr-3">Filed</th><th className="pr-3">Form</th><th className="pr-3">Issuer</th><th className="pr-3 text-right">Stake</th><th className="pr-3 text-right">Previous</th><th>Event</th></tr>
          </thead>
          <tbody>
            {d.stakes.map((s) => (
              <tr key={s.accession} data-testid="stake-row" className="border-t border-border">
                <td className="pr-3 font-mono">{s.filedAt.slice(0, 10)}</td>
                <td className="pr-3"><a href={s.docUrl} className="hover:underline" rel="noreferrer">{s.formType}</a></td>
                <td className="pr-3">{s.isLegacy ? <span className="text-muted-foreground">legacy filing (link only)</span> : <Issuer i={s.issuer} excluded={s.excluded} />}</td>
                <td className="pr-3 text-right font-mono">{pct(s.stakePct)}</td>
                <td className="pr-3 text-right font-mono">{s.isLegacy ? "" : pct(s.prevStakePct)}</td>
                <td className="font-mono">{s.eventDate ?? ""}</td>
              </tr>
            ))}
            {d.stakes.length === 0 && <tr><td colSpan={6} className="py-1 text-muted-foreground">None.</td></tr>}
          </tbody>
        </table>
      </section>

      <section data-testid="trades">
        <h2 className="mb-1 font-semibold">Form 4 trades</h2>
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr><th className="pr-3">Filed</th><th className="pr-3">Txn</th><th className="pr-3">Side</th><th className="pr-3">Issuer</th><th className="pr-3 text-right">Shares</th><th className="pr-3 text-right">Price</th><th className="text-right">Value</th></tr>
          </thead>
          <tbody>
            {d.trades.map((t, n) => (
              <tr key={`${t.accession}-${n}`} data-testid="trade-row" className="border-t border-border">
                <td className="pr-3 font-mono">{t.filedAt.slice(0, 10)}</td>
                <td className="pr-3 font-mono">{t.txnDate ?? ""}</td>
                <td className="pr-3">{t.code === "P" ? <Badge tone="good">Buy</Badge> : <Badge tone="muted">Sell</Badge>}{t.plan10b51 && <Badge tone="warn">10b5-1</Badge>}</td>
                <td className="pr-3"><Issuer i={t.issuer} excluded={t.excluded} /></td>
                <td className="pr-3 text-right font-mono">{Number(t.shares).toLocaleString("en-US")}</td>
                <td className="pr-3 text-right font-mono">{t.price}</td>
                <td className="text-right font-mono">{usd(t.valueUsd)}</td>
              </tr>
            ))}
            {d.trades.length === 0 && <tr><td colSpan={7} className="py-1 text-muted-foreground">None.</td></tr>}
          </tbody>
        </table>
        <p className="text-xs text-muted-foreground">Sells are shown, never alerted.</p>
      </section>

      {changes && <F13ChangesCard slug={d.slug} data={changes} holdingsPeriod={d.f13?.period ?? null} notFinal={notFinal} />}

      <section data-testid="f13">
        <h2 className="mb-1 font-semibold">Latest 13F holdings</h2>
        {d.f13 ? (
          <>
            <p className="text-xs text-muted-foreground">
              As of {d.f13.period} (filed {d.f13.filedAt.slice(0, 10)}{amended ? `, amended ${amended}` : ""}), {d.f13.holdingCount} positions, {usd(d.f13.totalValueUsd)} reported. Top {d.f13.holdings.length} by value.
              A 13F is a past position up to 45 days old, not a recommendation.
            </p>
            {d.f13.unappliedNewHoldings && (
              <p data-testid="new-holdings-note" className="text-xs text-amber-300">
                A 13F-HR/A (NEW HOLDINGS) filed {d.f13.unappliedNewHoldings.filedAt.slice(0, 10)} is stored but not merged, so these holdings may be incomplete.
              </p>
            )}
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr><th className="pr-3">Issuer</th><th className="pr-3">CUSIP</th><th className="pr-3 text-right">Shares</th><th className="pr-3 text-right">Value</th><th className="text-right">% of portfolio</th></tr>
              </thead>
              <tbody>
                {d.f13.holdings.map((h) => (
                  <tr key={h.cusip} data-testid="holding-row" className="border-t border-border">
                    <td className="pr-3">{h.issuer.cik ? <Issuer i={h.issuer} excluded={h.excluded} /> : <span>{h.nameOfIssuer} <span className="text-xs text-muted-foreground">(unresolved)</span></span>}</td>
                    <td className="pr-3 font-mono text-xs">{h.cusip}</td>
                    <td className="pr-3 text-right font-mono">{Number(h.shares).toLocaleString("en-US")}</td>
                    <td className="pr-3 text-right font-mono">{usd(h.valueUsd)}</td>
                    <td className="text-right font-mono">{pct(h.pctOfPortfolio)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <p className="text-xs text-muted-foreground">No 13F stored.</p>
        )}
      </section>

      {d.f13 && (
        <details data-testid="f13-options" className="text-sm">
          <summary className="cursor-pointer text-xs text-muted-foreground">Options and other rows (not counted) · {options.length}</summary>
          <p className="text-xs text-muted-foreground">Put/call and principal-amount rows of the latest 13F: stored and shown, never part of the holdings or the changes above.</p>
          <table className="w-full text-sm">
            <tbody>
              {options.map((o, n) => (
                <tr key={`${o.cusip}-${n}`} className="border-t border-border">
                  <td className="pr-3">{o.name}</td>
                  <td className="pr-3 text-xs text-muted-foreground">{o.title ?? ""}</td>
                  <td className="pr-3">{o.putCall ?? o.prnType}</td>
                  <td className="pr-3 text-right font-mono">{grouped(o.shares)}</td>
                  <td className="text-right font-mono">{usdText(o.valueUsd)}</td>
                </tr>
              ))}
              {options.length === 0 && <tr><td className="py-1 text-muted-foreground">None.</td></tr>}
            </tbody>
          </table>
        </details>
      )}

      {warnings.length > 0 && (
        <section data-testid="f13-warnings" className="text-xs text-amber-300">
          {warnings.map((w) => <p key={w.accession}>13F {w.period} filed {w.filedAt} ({w.accession}): {w.warning}</p>)}
        </section>
      )}

      <section data-testid="investor-exclusions">
        <h2 className="mb-1 font-semibold">Excluded issuers</h2>
        <p className="text-xs">
          {d.excludedIssuers.map((e) => e.issuer.ticker ?? e.issuer.cik).join(", ")}
          {d.unresolvedExclusions.length > 0 && <span className="text-amber-300"> · unresolved: {d.unresolvedExclusions.join(", ")}</span>}
          {d.excludedIssuers.length + d.unresolvedExclusions.length === 0 && <span className="text-muted-foreground">None.</span>}
        </p>
      </section>
    </div>
  );
}
