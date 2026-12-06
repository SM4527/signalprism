import { excessClass, fmtExcess, fmtReturn, notEligibleText, RETURN_REASON_TEXT, waitingText } from "@/lib/returns/display";
import type { HorizonView, ReturnsView } from "@/lib/returns/view";

function Horizon({ h, bench, r }: { h: HorizonView; bench: string; r: ReturnsView }) {
  if (h.status === "ok" && h.retPct !== null && h.benchRetPct !== null && h.excessPp !== null) {
    return (
      <span data-testid={`returns-${h.days}`}>
        {h.days}d {fmtReturn(h.retPct)} vs {bench} {fmtReturn(h.benchRetPct)} (<span className={excessClass(h.excessPp)} data-testid={`returns-${h.days}-excess`}>{fmtExcess(h.excessPp)} pp</span>)
      </span>
    );
  }
  if (h.status === "pending") return <span data-testid={`returns-${h.days}`} className="text-muted-foreground">{h.days}d {waitingText(r, h)}</span>;
  return (
    <span data-testid={`returns-${h.days}`} className="text-muted-foreground" title={h.reason ? RETURN_REASON_TEXT[h.reason] : undefined}>
      {h.days}d — {h.reason ? RETURN_REASON_TEXT[h.reason] : "unavailable"}
    </span>
  );
}

/** Price return after filing for one signal: both horizons against the benchmark, with the dates it rests on. */
export function ReturnsLine({ returns, signal }: { returns: ReturnsView | null; signal: { planKind: string | null; roundTrip: boolean } }) {
  if (!returns) return <p className="text-xs text-muted-foreground" data-testid="returns-line">Price return after filing: {notEligibleText(signal)}</p>;
  const bench = returns.benchmark ?? "benchmark";
  const dates = returns.horizons.filter((h) => h.priceDate).map((h) => `${h.days}d ${h.priceDate}`);
  return (
    <div className="text-xs" data-testid="returns-line">
      <span className="text-muted-foreground">Price return after filing: </span>
      {returns.horizons.map((h, i) => (
        <span key={h.days}>
          {i > 0 && <span className="text-muted-foreground"> · </span>}
          <Horizon h={h} bench={bench} r={returns} />
        </span>
      ))}
      <p className="text-muted-foreground">
        Base: first close after the filing{returns.baseDate ? `, ${returns.baseDate}` : ""}
        {dates.length > 0 ? `; price dates ${dates.join(", ")}` : ""}; split-adjusted, dividends excluded.
      </p>
    </div>
  );
}
