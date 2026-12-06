import { horizonCell } from "@/lib/returns/display";
import type { ReturnsView } from "@/lib/returns/view";

/** One Signals-table cell: excess over the benchmark at a horizon (`+4.2`), `…` while waiting, `—` when unavailable. */
export function ReturnCell({ s, days, testId }: { s: { returns: ReturnsView | null; planKind: string | null; roundTrip: boolean }; days: number; testId: string }) {
  const c = horizonCell(s.returns, days, s);
  return (
    <td className={`pr-3 text-right font-mono ${c.className}`} data-testid={testId} title={c.title || undefined}>{c.text}</td>
  );
}
