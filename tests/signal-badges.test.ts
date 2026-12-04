import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SignalBadges } from "@/components/badge";
import { openDb } from "@/lib/db";
import { DEFAULT_FILTERS, listSignals } from "@/lib/queries/signals";
import { seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

describe("Round trip badge", () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  seedSample(db, "2026-11-26");
  const rows = listSignals(db, { ...DEFAULT_FILTERS, days: 400, hideRoundTrips: false }, "2026-11-26");
  const html = (ticker: string) => renderToStaticMarkup(createElement(SignalBadges, { s: rows.find((r) => r.ticker === ticker)! }));

  it("shows on a round trip, muted, with the sold shares in its hint", () => {
    const out = html("HLCM");
    expect(out).toContain("Round trip");
    expect(out).toContain("bg-muted");
    expect(out).toContain("Sold 50000 shares");
  });

  it("does not show on a partial sale", () => {
    expect(html("IRBK")).not.toContain("Round trip");
  });
});
