import { displayParts, scoreText, type ScorePart } from "@/lib/signals/score";

export function ScoreBreakdown({ score, parts, roundTrip = false }: { score: number; parts: ScorePart[]; roundTrip?: boolean }) {
  return (
    <span data-testid="score-breakdown" className="text-xs text-muted-foreground">
      {scoreText(score, displayParts(parts, roundTrip))}
      {roundTrip && <span data-testid="round-trip-note"> (buy-side factors not shown for round trips)</span>}
    </span>
  );
}
