import { Badge } from "@/components/badge";
import { issuerChangeLine } from "@/lib/f13-words";
import { compactShares, quarterLabel } from "@/lib/investors/f13-summary";
import type { issuerChange } from "@/lib/queries/f13-changes";
import type { BigInvestorEntry } from "@/lib/queries/investors";
import Link from "next/link";

const pct = (v: string) => `${Number(v).toFixed(1)}%`;
const usd = (v: string) => `$${Number(v).toLocaleString("en-US")}`;

/** Followed investors with an open stake, a latest-13F holding or Form 4 trades in this company. Past positions, not advice. */
export function BigInvestorsCard({ entries, changes = {} }: { entries: BigInvestorEntry[]; changes?: Record<string, ReturnType<typeof issuerChange>> }) {
  if (entries.length === 0) return null;
  return (
    <section data-testid="big-investors" className="rounded border border-border p-2">
      <h2 className="mb-1 font-semibold">Big investors</h2>
      <ul className="space-y-1 text-sm">
        {entries.map((e) => (
          <li key={e.slug} data-testid="big-investor" className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Link href={`/investors/${e.slug}`} className="font-semibold hover:underline">{e.displayName}</Link>
            {e.excluded && (
              <span title="Excluded for this investor: shown here, never alerted and never a badge"><Badge tone="warn">Excluded</Badge></span>
            )}
            {e.stake && (
              <span className="font-mono">
                <a href={e.stake.docUrl} rel="noreferrer" className="hover:underline">{e.stake.formType}</a> {pct(e.stake.stakePct)}
                {e.stake.prevStakePct !== null && ` (was ${pct(e.stake.prevStakePct)})`}, filed {e.stake.filedAt.slice(0, 10)}
              </span>
            )}
            {e.f13 && (
              <span className="font-mono">13F as of {e.f13.period}: {Number(e.f13.shares).toLocaleString("en-US")} sh, {usd(e.f13.valueUsd)}</span>
            )}
            {changes[e.slug] && (
              <span className="font-mono" data-testid="big-investor-change">{issuerChangeLine(changes[e.slug]!, quarterLabel, compactShares)}</span>
            )}
            {e.trades.map((t, n) => (
              <span key={`${t.accession}-${n}`} className="font-mono" data-testid="big-investor-trade">
                {t.code === "P" ? "bought" : "sold"} {Number(t.shares).toLocaleString("en-US")} sh at ${t.price} ({t.txnDate ?? t.filedAt.slice(0, 10)})
              </span>
            ))}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-muted-foreground">Filed positions are in the past (a 13F is up to 45 days old), not recommendations.</p>
    </section>
  );
}
