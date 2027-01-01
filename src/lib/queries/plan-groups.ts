import Decimal from "decimal.js";
import type { SignalListRow } from "./signals.ts";

export interface EsppGroup {
  /** `YYYY-MM` of the transaction dates. */
  month: string;
  signals: SignalListRow[];
  insiders: number;
  value: string;
}

export type TickerItem = { signal: SignalListRow } | { group: EsppGroup };

/**
 * Collapse each calendar month's ESPP buys (by transaction date) into one group when there are two or more. `signals`
 * are newest filed first; a group sits where its newest filing was. `personOf` says which insider a signal belongs to.
 */
export function groupEspp(signals: SignalListRow[], personOf: (s: SignalListRow) => string): TickerItem[] {
  const months = Map.groupBy(signals.filter((s) => s.planKind === "espp"), (s) => s.txnDate.slice(0, 7));
  return signals.flatMap((signal): TickerItem[] => {
    const month = signal.txnDate.slice(0, 7);
    const members = signal.planKind === "espp" ? months.get(month)! : [signal];
    if (members.length === 1) return [{ signal }];
    if (members[0] !== signal) return [];
    const value = members.reduce((sum, s) => sum.plus(s.value), new Decimal(0)).toFixed();
    return [{ group: { month, signals: members, insiders: new Set(members.map(personOf)).size, value } }];
  });
}
