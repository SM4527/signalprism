import type { SignalListRow } from "@/lib/queries/signals";
import { PLAN_LABEL } from "@/lib/signals/plan";

const TONE = {
  good: "bg-emerald-500/15 text-emerald-300",
  warn: "bg-amber-500/15 text-amber-300",
  info: "bg-sky-500/15 text-sky-300",
  muted: "bg-muted text-muted-foreground",
} as const;

export function Badge({ tone, children }: { tone: keyof typeof TONE; children: React.ReactNode }) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium leading-4 ${TONE[tone]}`}>{children}</span>;
}

/** Tooltip text: each investor with its basis (13F period or open 13D/13G stake). */
export const superinvestorTitle = (basis: NonNullable<SignalListRow["superinvestorBasis"]>) =>
  basis.map((b) => `${b.investor}: ${b.basis.join(" + ")}`).join("\n");

/** All badges of one signal: Cluster, New position, Late, Indirect, Non-common, and the rest. */
export function SignalBadges({ s }: { s: SignalListRow }) {
  return (
    <span className="flex flex-wrap gap-1">
      {s.inCluster && <Badge tone="good">Cluster</Badge>}
      {s.newPosition && <Badge tone="good">New position</Badge>}
      {s.heldVia === "direct" && <Badge tone="info">Held now: directly</Badge>}
      {s.heldVia === "funds" && <Badge tone="info">Held now: via funds</Badge>}
      {s.late && <Badge tone="warn">Late</Badge>}
      {s.indirect && <Badge tone="muted">Indirect</Badge>}
      {s.nonCommon && <Badge tone="muted">Non-common</Badge>}
      {s.securityClass && <Badge tone="muted">{s.securityClass}</Badge>}
      {s.planKind && <Badge tone="warn">{PLAN_LABEL[s.planKind]}</Badge>}
      {s.roundTrip && (
        <span title={`Sold ${s.soldSameDayShares} shares the same day: market-making or a hedge, not conviction`}>
          <Badge tone="muted">Round trip</Badge>
        </span>
      )}
      {s.source === "investor" && <Badge tone="info">Investor buy</Badge>}
      {s.superinvestorBasis && (
        <span data-testid="superinvestor-badge" title={superinvestorTitle(s.superinvestorBasis)}>
          <Badge tone="good">Superinvestor</Badge>
        </span>
      )}
      {s.planSuspected &&<Badge tone="warn">10b5-1 suspected</Badge>}
      {s.formType === "4/A" && <Badge tone="muted">Amended</Badge>}
    </span>
  );
}
