import { excessClass, fmtExcess } from "@/lib/returns/display";
import { fmtBeat, MIN_N, type CheckGroup } from "@/lib/returns/score-check";
import { TABLE_HEAD } from "@/components/styles";

const HORIZONS = [30, 90];

/** Does the score mean anything? Median excess return over the benchmark by group; small groups say "too few". */
export function ScoreCheckCard({ groups, benchmark }: { groups: CheckGroup[]; benchmark: string }) {
  return (
    <div data-testid="score-check" className="space-y-1">
      <h3 className="text-sm font-semibold">Score check</h3>
      <table className="w-auto text-sm">
        <thead className={TABLE_HEAD}>
          <tr>
            <th className="pr-3">Group</th>
            {HORIZONS.map((d) => (
              <th key={d} colSpan={3} className="border-b border-l border-border px-3 pb-1 text-center font-semibold text-foreground" data-testid={`score-check-head-${d}`}>{d} days</th>
            ))}
          </tr>
          <tr>
            <th />
            {HORIZONS.flatMap((d) => [
              <th key={`${d}n`} className="border-l border-border pl-3 pr-3 text-right">n</th>,
              <th key={`${d}m`} className="pr-3 text-right" title={`Median of (stock price return − ${benchmark} price return), percentage points`}>Median excess</th>,
              <th key={`${d}b`} className="pr-3 text-right" title={`Share of signals that beat ${benchmark}`}>Beat {benchmark}</th>,
            ])}
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.label} className="border-t border-border" data-testid="score-check-row">
              <td className="pr-3">{g.label}</td>
              {HORIZONS.flatMap((d) => {
                const c = g.cells[d];
                const nCell = <td key={`${d}n`} className="border-l border-border pl-3 pr-3 text-right font-mono">{c.n}</td>;
                if (c.n === 0) return [nCell, <td key={`${d}z`} colSpan={2} className="pr-3 text-center text-muted-foreground" data-testid="no-returns" title="No signals with a price return at this horizon yet">—</td>];
                return c.tooFew
                  ? [
                      nCell,
                      <td key={`${d}t`} colSpan={2} className="pr-3 text-center text-muted-foreground" data-testid="too-few" title={`Fewer than ${MIN_N} signals: not enough to say anything`}>too few</td>,
                    ]
                  : [
                      nCell,
                      <td key={`${d}m`} className={`pr-3 text-right font-mono ${excessClass(c.median!)}`}>{fmtExcess(c.median!)} pp</td>,
                      <td key={`${d}b`} className="pr-3 text-right font-mono">{fmtBeat(c.beat!, c.n)}</td>,
                    ];
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-muted-foreground">
        Price return vs {benchmark} from the first close after filing. Small samples; not a prediction.
      </p>
    </div>
  );
}
