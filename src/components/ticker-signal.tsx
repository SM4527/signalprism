import { Badge, SignalBadges } from "@/components/badge";
import { ReturnsLine } from "@/components/returns-line";
import { ScoreBreakdown } from "@/components/score-breakdown";
import { SecLink } from "@/components/sec-link";
import { displayTitle, formatEt, formatIncreaseTable, formatPrice, formatShares, formatUsd } from "@/lib/format";
import type { AdsTag } from "@/lib/queries/ads";
import type { EsppGroup } from "@/lib/queries/plan-groups";
import type { SignalListRow } from "@/lib/queries/signals";

/** One signal on the ticker page. */
export function TickerSignal({ s, ads }: { s: SignalListRow; ads?: AdsTag }) {
  return (
    <li data-testid="ticker-signal" className="rounded border border-border p-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-mono font-semibold">{s.score}</span>
        <span>{s.ownerNames.join(", ")} <span className="text-muted-foreground">({displayTitle(s.titleRaw, s.role)})</span></span>
        <span className="font-mono">{formatUsd(s.value)}</span>
        <span className="font-mono">{formatShares(s.shares)} sh at {formatPrice(s.avgPrice)}</span>
        <span className="font-mono">{formatIncreaseTable(s.pctIncrease, s.newPosition, s.roundTrip)}</span>
        <span className="font-mono">bought {s.txnDate}, filed {formatEt(s.filedAt)}</span>
        {ads && (
          <span data-testid="ads-tag">
            <Badge tone="muted">{ads}</Badge>
          </span>
        )}
        <SignalBadges s={s} />
        <SecLink issuerCik={s.issuerCik} accession={s.accession} />
      </div>
      <ScoreBreakdown score={s.score} parts={s.parts} roundTrip={s.roundTrip} />
      <ReturnsLine returns={s.returns} signal={s} />
      {s.soldSameDayShares !== "0" && (
        <p className="text-xs text-muted-foreground" data-testid="sold-same-day">
          Sold {formatShares(s.soldSameDayShares)} sh the same day{s.roundTrip ? ": round trip, not counted as conviction" : ""}.
        </p>
      )}
      {s.footnotes.map((n) => (
        <p key={n} className="text-xs text-muted-foreground">Footnote: {n}</p>
      ))}
    </li>
  );
}

const monthLabel = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A month's ESPP buys as one collapsed line. */
export function TickerEsppGroup({ group, ads }: { group: EsppGroup; ads?: Map<number, AdsTag> }) {
  return (
    <li data-testid="espp-group" className="text-sm">
      <details className="rounded border border-border p-2">
        <summary className="cursor-pointer">
          ESPP · {monthLabel(group.month)} · {count(group.signals.length, "buy")} by {count(group.insiders, "insider")} · {formatUsd(group.value)}
        </summary>
        <ul className="mt-2 space-y-2">
          {group.signals.map((s) => (
            <TickerSignal key={s.id} s={s} ads={ads?.get(s.filingId)} />
          ))}
        </ul>
      </details>
    </li>
  );
}
