import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import TickerPage from "@/app/ticker/[ticker]/page";
import { TickerEsppGroup } from "@/components/ticker-signal";
import { getDb } from "@/lib/db";
import { groupEspp, type TickerItem } from "@/lib/queries/plan-groups";
import type { SignalListRow } from "@/lib/queries/signals";
import { seedSample } from "@/lib/seed-sample";
import { insiderKeys } from "@/lib/signals/clusters";
import type { SignalRow } from "@/lib/signals/issuer-rows";
import { seedDefaults } from "@/lib/signals/rules";
import { stubConfigEnv } from "./env";

let nextId = 0;
const row = (txnDate: string, planKind: SignalListRow["planKind"] = "espp", who = "a", value = "100.10") =>
  ({ id: ++nextId, txnDate, planKind, value, ownerNames: [who] }) as SignalListRow;
const group = (signals: SignalListRow[]) => groupEspp(signals, (s) => s.ownerNames[0]);
const shape = (items: TickerItem[]) => items.map((i) => ("group" in i ? `${i.group.month}x${i.group.signals.length}` : i.signal.id));

describe("ESPP month groups", () => {
  it("makes one group per month, with exact value sums and distinct insiders", () => {
    const [nov, oct] = group([row("2026-11-30"), row("2026-11-02", "espp", "b"), row("2026-11-01"), row("2026-10-15"), row("2026-10-01")]);
    expect("group" in nov && nov.group).toMatchObject({ month: "2026-11", insiders: 2, value: "300.3" });
    expect("group" in oct && oct.group).toMatchObject({ month: "2026-10", insiders: 1, value: "200.2" });
  });

  it("keeps a single ESPP buy, other plan kinds and discretionary buys as rows", () => {
    const rows = [row("2026-11-20"), row("2026-11-19", "10b5-1"), row("2026-11-18", "drip"), row("2026-11-17", "401k"), row("2026-11-16", null)];
    expect(shape(group(rows))).toEqual(rows.map((r) => r.id));
  });

  it("places a group at its newest filing, around a discretionary buy between its ESPP buys", () => {
    const first = row("2026-10-01", null);
    const between = row("2026-11-10", null);
    expect(shape(group([row("2026-11-20"), between, row("2026-11-05"), first]))).toEqual(["2026-11x2", between.id, first.id]);
  });

  it("says buy and insider in the singular when there is one", () => {
    const [item] = group([row("2026-11-20"), row("2026-11-19")]);
    const out = renderToStaticMarkup(createElement(TickerEsppGroup, { group: { ...("group" in item ? item.group : null!), signals: [], insiders: 1 } }));
    expect(out).toContain("ESPP · Nov 2026 · 0 buys by 1 insider · $200");
  });
});

describe("the ticker page", () => {
  stubConfigEnv({ DB_PATH: ":memory:" });
  const db = getDb(":memory:");
  seedDefaults(db);
  seedSample(db, "2026-12-03");
  const page = async (ticker: string) =>
    renderToStaticMarkup(await (TickerPage as (p: unknown) => Promise<React.ReactElement>)({ params: Promise.resolve({ ticker }), searchParams: Promise.resolve({}) }));

  it("shows the sample's two ESPP months as closed groups and keeps the heading count", async () => {
    const out = await page("QZMWF");
    expect(out.match(/data-testid="espp-group"/g)).toHaveLength(2);
    expect(out).toMatch(/3 buys by 3 insiders/);
    expect(out).toMatch(/2 buys by 2 insiders/);
    expect(out.match(/data-testid="ticker-signal"/g)).toHaveLength(6);
    expect(out).toContain("Signals (6, 5 plan)");
    expect(out).not.toContain("<details open");
  });

  it("renders an issuer with no ESPP buys as plain rows", async () => {
    const out = await page("ACMR");
    expect(out).toContain('data-testid="ticker-signal"');
    expect(out).not.toContain('data-testid="espp-group"');
  });
});

describe("joint filers", () => {
  it("count as one insider, also when one of them files alone", () => {
    const owner = (id: number, cik: string, joint: string | null) => ({ id, owner_cik: cik, owner_name: cik, joint_group_id: joint }) as SignalRow;
    // One joint filing by A and B (shown as one row, id 1), then B alone.
    const keyOf = insiderKeys([owner(1, "A", "g"), owner(2, "B", "g"), owner(3, "B", null)]);
    const persons = new Map([[1, keyOf(owner(1, "A", "g"))], [3, keyOf(owner(3, "B", null))]]);
    const rows = [1, 3].map((id) => ({ ...row("2026-11-20"), id }));
    const [item] = groupEspp(rows, (s) => persons.get(s.id)!);
    expect("group" in item && item.group.insiders).toBe(1);
  });
});
