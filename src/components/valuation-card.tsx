import { PLAN_PURCHASE_TEXT, fmtFixed, fmtPct0, fmtPrice, fmtRatio, fmtSignedPct, halfNotices, reasonOf, REASON_TEXT } from "@/lib/enrich/display";
import type { EnrichmentRow } from "@/lib/enrich/store";
import { formatEt } from "@/lib/format";
import { Badge } from "./badge";

const EQUITY_TEXT: Record<string, string> = {
  StockholdersEquity: "stockholders' equity",
  StockholdersEquityLessMinorityInterest: "equity including non-controlling interests, less minority interest",
  StockholdersEquityInclNci: "equity including non-controlling interests",
};

const TONE = { ok: "good", partial: "warn", failed: "warn", timeout: "muted" } as const;

function Row({ k, v, note, id }: { k: string; v: React.ReactNode; note?: React.ReactNode; id: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2" data-testid={id}>
      <dt className="w-40 shrink-0 text-muted-foreground">{k}</dt>
      <dd className="font-mono">{v}</dd>
      {note && <dd className="text-xs text-muted-foreground">{note}</dd>}
    </div>
  );
}

/** Why a value is `—` or n/m, in words, with the EPS or equity figure that explains an n/m. */
function why(e: EnrichmentRow, field: string, extra?: string): string | undefined {
  const r = reasonOf(e, field);
  return r ? `${REASON_TEXT[r] ?? r}${extra ?? ""}` : undefined;
}

/**
 * Price and valuation snapshot of one signal (PLAN 20.7): values with their dates, the EPS basis and its caveats,
 * n/m explained with the figure behind it, and where the data came from. Public market data only.
 */
export function ValuationCard({ e, sample, windowDays, signalTicker }: { e: EnrichmentRow; sample: boolean; windowDays: number; signalTicker?: string }) {
  const notices = halfNotices(e, { sample, windowDays });
  const epsExtra = e.epsTtm !== null ? ` (EPS ${e.epsTtm})` : "";
  const equityNote = e.equityTag ? EQUITY_TEXT[e.equityTag] ?? e.equityTag : null;
  return (
    <section className="rounded border border-border p-3 text-sm" data-testid="valuation-card">
      <header className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="font-semibold">Valuation</h2>
        <Badge tone={TONE[e.status]}>{e.status}</Badge>
        <span className="text-xs text-muted-foreground" data-testid="valuation-asof">as of {formatEt(e.asOf)}</span>
        {e.ticker && signalTicker && e.ticker !== signalTicker && (
          <span className="text-xs text-muted-foreground" data-testid="priced-ticker">priced as {e.ticker} (the exchange-listed line)</span>
        )}
      </header>

      <div className="grid gap-4 sm:grid-cols-2">
        <dl className="space-y-1" data-testid="valuation-price">
          <h3 className="text-xs font-semibold uppercase text-muted-foreground">Price</h3>
          {notices.price && <p className="text-muted-foreground" data-testid="price-notice">{notices.price}</p>}
          {e.close !== null && (
            <>
              <Row id="v-close" k="Close" v={fmtPrice(e.close)} note={e.closeDate ? `on ${e.closeDate}` : undefined} />
              <Row id="v-dma" k="200-day average" v={fmtPrice(e.dma200)} note={why(e, "dma200")} />
              <Row id="v-vs-dma" k="vs 200-day average" v={fmtSignedPct(e.pctVsDma)} note={why(e, "pct_vs_dma")} />
              <Row
                id="v-52w"
                k="52-week range"
                v={e.low52w !== null && e.high52w !== null ? `${fmtPrice(e.low52w)} – ${fmtPrice(e.high52w)}` : "—"}
                note={e.pos52w !== null ? `close at ${fmtPct0(e.pos52w)} of the range` : why(e, "pos_52w")}
              />
            </>
          )}
        </dl>

        <dl className="space-y-1" data-testid="valuation-fundamentals">
          <h3 className="text-xs font-semibold uppercase text-muted-foreground">Fundamentals</h3>
          {notices.fundamentals && <p className="text-muted-foreground" data-testid="fundamentals-notice">{notices.fundamentals}</p>}
          <Row
            id="v-eps"
            k="EPS, trailing 12 months"
            v={e.epsTtm ?? "—"}
            note={
              e.epsTtm !== null ? (
                <>
                  {e.epsBasis} EPS, approx (sum of four quarters)
                  {e.epsQ4Derived && <span data-testid="q4-derived"> · Q4 derived (full year less nine months)</span>}
                </>
              ) : (
                why(e, "eps_ttm")
              )
            }
          />
          <Row id="v-pe" k="P/E" v={fmtRatio(e.peTtm, reasonOf(e, "pe_ttm"))} note={e.peTtm === null ? why(e, "pe_ttm", epsExtra) : undefined} />
          <Row
            id="v-pe-buy"
            k="P/E at insider's price"
            v={fmtRatio(e.peAtInsiderPrice, reasonOf(e, "pe_at_insider_price"))}
            note={e.peAtInsiderPrice === null ? why(e, "pe_at_insider_price", epsExtra) : undefined}
          />
          <Row id="v-bvps" k="Book value per share" v={fmtFixed(e.bvps, 2)} note={e.bvps === null ? why(e, "bvps") : equityNote ? `from ${equityNote}` : undefined} />
          <Row id="v-pb" k="P/B" v={fmtRatio(e.pb, reasonOf(e, "pb"))} note={e.pb === null ? why(e, "pb") : undefined} />
          {e.equityIncludesNci && (
            <p className="text-xs text-muted-foreground" data-testid="nci-note">Equity includes non-controlling interests (no minority-interest figure was reported to remove).</p>
          )}
          {e.fundamentalsPeriodEnd && (
            <Row id="v-period" k="Latest quarter ended" v={e.fundamentalsPeriodEnd} />
          )}
        </dl>
      </div>

      <footer className="mt-2 text-xs text-muted-foreground" data-testid="valuation-source">
        Prices: {e.priceSource ?? "none"}. Fundamentals: {sample ? "sample fixtures" : "SEC XBRL company facts"}. Not investment advice.
      </footer>
    </section>
  );
}

/** Shown instead of the card when the newest signal is a plan purchase: those are never enriched. */
export function PlanPurchaseNotice() {
  return (
    <p className="rounded border border-border p-3 text-sm text-muted-foreground" data-testid="plan-purchase-notice">
      {PLAN_PURCHASE_TEXT}
    </p>
  );
}
