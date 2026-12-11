import { describe, expect, it } from "vitest";
import { evaluateAlerts } from "@/lib/notify/evaluate";
import { LIMITS } from "@/lib/notify/format";
import { fixtureXml } from "../sec/fixtures";
import { ACTIVIST_CIK, ingestInvestor, investorId, notifications, setupInvestorDb } from "../investors/helpers";

const payloadOf = (n: { payload_json: string }) => JSON.parse(n.payload_json) as { title: string; body: string; url: string; priority: number };

describe("followed-investor Form 4 rule", () => {
  it("pushes a buy of $1M or more, once, with the investor title and only title/body/url/priority stored", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    const [n, ...rest] = notifications(db);
    expect(rest).toEqual([]);
    expect(n).toMatchObject({ kind: "investor", rule_id: null, status: "held", priority: 0 });
    const p = payloadOf(n);
    expect(Object.keys(p).sort()).toEqual(["body", "priority", "title", "url"]);
    expect(p.title).toBe("Sample Activist LP (synthetic) · buys IRWP · $1.8M · Form 4");
    expect(p.body).toContain("Role: 10% owner");
    expect(p.url).toBe("https://www.sec.gov/Archives/edgar/data/9700001/I1/I-1-index.htm");
  });

  it("makes no row below the threshold, and follows a changed threshold", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_small.xml", "I-2", "2026-11-19");
    expect(notifications(db)).toEqual([]);
    db.prepare("UPDATE notification_config SET investor_f4_min_value = '300000'").run();
    ingestInvestor(db, "synthetic_investor_buy_small.xml", "I-3", "2026-11-19");
    expect(notifications(db)).toHaveLength(1);
  });

  it("an excluded issuer is stored and shown but never alerts, through any rule", () => {
    const db = setupInvestorDb();
    db.prepare("UPDATE alert_rule SET include_ten_pct = 1, min_value = '1', roles_json = '[\"HOLDER_10PCT\",\"CEO\"]'").run();
    ingestInvestor(db, "synthetic_investor_excluded.xml", "I-X", "2026-11-19");
    expect(db.prepare("SELECT count(*) FROM signal WHERE issuer_cik = '0009700009'").pluck().get()).toBe(1);
    expect(notifications(db)).toEqual([]);
  });

  it("a disabled investor is silent", () => {
    const db = setupInvestorDb();
    db.prepare("UPDATE investor SET enabled = 0").run();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    expect(notifications(db)).toEqual([]);
  });

  it("a joint group pushes once, naming both owners", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_joint.xml", "I-J", "2026-11-19");
    const rows = notifications(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].dedup_key).toMatch(/^inv:f4:\d+\|joint:/);
    expect(payloadOf(rows[0]).body).toContain("Sample Activist LP");
    expect(payloadOf(rows[0]).body).toContain("Sample Activist GP LLC");
  });

  it("is deduplicated: re-ingesting or re-evaluating adds nothing", () => {
    const db = setupInvestorDb();
    const first = ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    expect(ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19").status).toBe("duplicate");
    const n = evaluateAlerts(db, { issuerCik: "0009700001", newSignalIds: first.signalIds, replaced: new Map(), repushIds: [], now: new Date("2026-11-19T15:00:00Z") });
    expect(n).toBe(0);
    expect(notifications(db)).toHaveLength(1);
  });

  it("a historical (backfill) signal never alerts", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19", { historical: true });
    expect(notifications(db)).toEqual([]);
  });

  it("a late buy still pushes and says so in the body", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_late.xml", "I-L", "2026-11-17");
    const [n] = notifications(db);
    expect(payloadOf(n).body).toMatch(/Late \(\d+ business days\)/);
  });

  it("a 4/A pushes again only when the value moved by more than 20%", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    ingestInvestor(db, "synthetic_investor_buy_large_4a.xml", "I-1A", "2026-11-20"); // 400K -> 800K shares: doubles
    expect(notifications(db).filter((n) => n.kind === "investor")).toHaveLength(2);
    expect(payloadOf(notifications(db)[1]).body).toContain("Amended");
  });

  it("a 4/A that moves the value by 20% or less does not push again", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    // 400,000 -> 460,000 shares (+15%), same price: below the repush threshold.
    const xml = fixtureXml("synthetic_investor_buy_large_4a.xml").replace("<value>800000</value>", "<value>460000</value>");
    ingestInvestor(db, "synthetic_investor_buy_large_4a.xml", "I-1A", "2026-11-20", { xml });
    expect(notifications(db).filter((n) => n.kind === "investor")).toHaveLength(1);
  });

  it("title, body and URL stay within the Pushover limits", () => {
    const db = setupInvestorDb([{ slug: "long", displayName: "X".repeat(400), filers: [{ cik: ACTIVIST_CIK }], enabled: true, excludeTickers: [] }]);
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    const p = payloadOf(notifications(db)[0]);
    expect(p.title.length).toBeLessThanOrEqual(LIMITS.title);
    expect(p.body.length).toBeLessThanOrEqual(LIMITS.message);
    expect(p.url.length).toBeLessThanOrEqual(LIMITS.url);
  });

  describe("one push per signal across the investor rule and an alert rule", () => {
    it("a followed investor who is a DIRECTOR with the director toggle on gets one row, the investor title, the role named", () => {
      const db = setupInvestorDb();
      db.prepare("UPDATE alert_rule SET include_directors = 1").run(); // director minimum $250K; the buy is $1.5M
      ingestInvestor(db, "synthetic_investor_director.xml", "I-D", "2026-11-19");
      const rows = notifications(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "investor", rule_id: null });
      const p = payloadOf(rows[0]);
      expect(p.title).toBe("Sample Activist LP (synthetic) · Director buys PNCR · $1.5M · Form 4");
      expect(p.body).toContain("Role: Director");
    });

    it("below the investor threshold, the alert rule still pushes the director buy (once)", () => {
      const db = setupInvestorDb();
      db.prepare("UPDATE alert_rule SET include_directors = 1").run();
      db.prepare("UPDATE notification_config SET investor_f4_min_value = '5000000'").run();
      ingestInvestor(db, "synthetic_investor_director.xml", "I-D", "2026-11-19");
      const rows = notifications(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "signal" });
      expect(rows[0].rule_id).not.toBeNull();
    });

    it("with the director toggle off, only the investor rule pushes", () => {
      const db = setupInvestorDb();
      ingestInvestor(db, "synthetic_investor_director.xml", "I-D", "2026-11-19");
      expect(notifications(db).map((n) => n.kind)).toEqual(["investor"]);
    });
  });

  it("the investor id is on the signal row the rule read", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    expect(notifications(db)[0].signal_id).toBe(db.prepare("SELECT id FROM signal WHERE investor_id = ?").pluck().get(investorId(db)));
  });
});
