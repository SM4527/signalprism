import { Badge } from "@/components/badge";
import type { CompanyRow } from "@/lib/queries/companies";

export function SourceChips({ c }: { c: CompanyRow }) {
  return (
    <span className="flex gap-1">
      {c.inDirect && <Badge tone="info">direct</Badge>}
      {c.inFunds && <Badge tone="info">funds</Badge>}
      {c.inManual && <Badge tone="muted">manual</Badge>}
      {c.inFundsExposure && !c.inFunds && (
        <span
          title="Held through your funds (found by FolioPrism's exposure lookup)"
          className="inline-block rounded border border-dashed border-sky-400/40 px-1.5 py-px text-[11px] italic leading-4 text-sky-300/80"
        >
          via funds
        </span>
      )}
    </span>
  );
}
