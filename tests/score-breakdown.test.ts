import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScoreBreakdown } from "@/components/score-breakdown";

const parts = [
  { label: "CEO", points: 3 },
  { label: "+25.0% holdings", points: 2 },
  { label: "round trip", points: -3 },
];
const html = (roundTrip: boolean) => renderToStaticMarkup(createElement(ScoreBreakdown, { score: 2, parts, roundTrip }));

describe("ScoreBreakdown", () => {
  it("hides the holdings-increase factor on a round trip but keeps the penalty and score", () => {
    const out = html(true);
    expect(out).not.toContain("holdings");
    expect(out).toContain("round trip -3");
    expect(out).toContain("Score 2");
    expect(out).toContain("(buy-side factors not shown for round trips)");
  });
  it("hides a new-position factor on a round trip", () => {
    const out = renderToStaticMarkup(createElement(ScoreBreakdown, { score: 1, parts: [{ label: "new position", points: 2 }, { label: "round trip", points: -3 }], roundTrip: true }));
    expect(out).not.toContain("new position");
  });
  it("shows it otherwise", () => {
    expect(html(false)).toContain("+25.0% holdings +2");
    expect(html(false)).not.toContain("buy-side factors");
  });
});
