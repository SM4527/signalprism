import { afterEach, describe, expect, it, vi } from "vitest";
import { pinCusip, addExclusion, removeExclusion } from "@/lib/investors/admin";
import { refreshAllF13, refreshF13 } from "@/lib/investors/f13-changes";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { buildCorrection, buildSummary, compactShares, correctionGate, diffItems, queueF13Notifications, shortNote, summaryGate, summaryItems, type NotifyContext } from "@/lib/investors/f13-summary";
import { LIMITS } from "@/lib/notify/format";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb, type Db } from "./helpers";

afterEach(() => vi.unstubAllEnvs());

const T = (iso: string) => new Date(`${iso}T15:00:00Z`);
const LIVE: NotifyContext = { mock: false, trigger: "poll" };
const POLL_NOW = T("2026-11-12");

function put(db: Db, dir: string, accession: string, filedAt: string, o: { now?: string; via?: "poll" | "backfill"; notify?: { mock: boolean }; period?: string } = {}) {
  const sub = (x: string) => (o.period ? x.replace(/\d{2}-\d{2}-\d{4}/g, o.period) : x);
  return ingestF13Filing(
    db,
    { accession, filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: sub(f13Xml(dir, "infotable.xml")), via: o.via, notify: o.notify },
    T(o.now ?? filedAt),
  );
}
/** Q2 stored (no_previous), then Q3 ingested live: Q3 completes through a poll with a final diff. */
function scenario(o: { notify?: { mock: boolean } | null; now?: string; filedAt?: string; via?: "poll" | "backfill" } = {}) {
  const db = setupInvestorDb();
  db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('THTA', '0009000777', 'Theta Name Holdings Inc', 't')").run();
  put(db, "synthetic_chg_prev", "P-1", "2026-08-10", { notify: { mock: false } });
  put(db, "synthetic_chg_now", "N-1", o.filedAt ?? "2026-11-10", { now: o.now ?? "2026-11-12", via: o.via, notify: o.notify === null ? undefined : (o.notify ?? { mock: false }) });
  return db;
}
const rows = (db: Db) => db.prepare("SELECT kind, dedup_key AS key, status, digest, priority, payload_json AS payload, f13_investor_id AS inv, f13_period AS period FROM notification_log WHERE kind = 'f13' ORDER BY id").all() as { kind: string; key: string; status: string; digest: number; priority: number; payload: string; inv: number; period: string }[];
const period = (db: Db, p = "2026-09-30") => db.prepare("SELECT * FROM f13_period WHERE investor_id = ? AND period = ?").get(investorId(db), p) as Record<string, string | number | null>;
const mode = (db: Db, m: string) => db.prepare("UPDATE notification_config SET investor_13f_summary_mode = ?").run(m);

describe("first summary through a live poll", () => {
  it("queues one held row: digest by default, dedup key (investor, period), only title/body/url/priority, and records what it listed", () => {
    const db = scenario();
    const r = rows(db);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: "f13", key: `f13:sum:${investorId(db)}:2026-09-30`, status: "held", digest: 1, priority: 0, inv: investorId(db), period: "2026-09-30" });
    expect(Object.keys(JSON.parse(r[0].payload)).sort()).toEqual(["body", "priority", "title", "url"]);
    const p = period(db);
    expect(p.summary_sent_at).toBe(POLL_NOW.toISOString());
    expect(JSON.parse(p.summary_items_json as string).map((i: { cusip: string }) => i.cusip).sort()).toEqual(summaryItems(db, investorId(db), "2026-09-30").map((i) => i.cusip).sort());
    expect(period(db, "2026-06-30").summary_sent_at).toBeNull(); // no_previous: no summary
  });

  it("push mode queues a non-digest row; off queues nothing", () => {
    const push = setupInvestorDb();
    mode(push, "push");
    put(push, "synthetic_chg_prev", "P-1", "2026-08-10", { notify: { mock: false } });
    put(push, "synthetic_chg_now", "N-1", "2026-11-10", { now: "2026-11-12", notify: { mock: false } });
    expect(rows(push).map((r) => r.digest)).toEqual([0]);
    const off = setupInvestorDb();
    mode(off, "off");
    put(off, "synthetic_chg_prev", "P-1", "2026-08-10", { notify: { mock: false } });
    put(off, "synthetic_chg_now", "N-1", "2026-11-10", { now: "2026-11-12", notify: { mock: false } });
    expect(rows(off)).toEqual([]);
    expect(period(off).summary_sent_at).toBeNull();
  });

  it("is idempotent: another recompute or evaluation queues nothing more", () => {
    const db = scenario();
    refreshF13(db, investorId(db), "2026-09-30", { via: "poll", now: POLL_NOW, notify: LIVE });
    expect(queueF13Notifications(db, investorId(db), LIVE, POLL_NOW)).toBe(0);
    expect(rows(db)).toHaveLength(1);
  });
});

describe("gate table: each condition false -> no send", () => {
  const sent = (db: Db, ctx: NotifyContext = LIVE, now = POLL_NOW) => queueF13Notifications(db, investorId(db), ctx, now);
  /** The scenario without notify, so the period is complete via 'poll' but unsent; then change one thing and evaluate. */
  const unsent = () => scenario({ notify: null });

  it("the unsent baseline is eligible (so every case below is one condition away)", () => {
    const db = unsent();
    expect(period(db)).toMatchObject({ status: "complete", diff_final: 1, completed_via: "poll", summary_sent_at: null });
    expect(summaryGate(db, investorId(db), "2026-09-30", { now: POLL_NOW, trigger: "poll", mock: false })).toEqual({ allowed: true, reasons: [] });
    expect(sent(db)).toBe(1);
  });
  it("mock mode: never", () => {
    const db = unsent();
    expect(sent(db, { mock: true, trigger: "poll" })).toBe(0);
    expect(summaryGate(db, investorId(db), "2026-09-30", { now: POLL_NOW, trigger: "poll", mock: true }).reasons).toContain("checked as a live poll; this stack is mock");
    expect(scenario({ notify: { mock: true } }).prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });
  it("diff_final = 0", () => {
    const db = unsent();
    db.prepare("UPDATE f13_period SET diff_final = 0 WHERE period = '2026-09-30'").run();
    expect(sent(db)).toBe(0);
  });
  it("completed_via migration or backfill (never poll/resolution)", () => {
    for (const via of ["migration", "backfill"]) {
      const db = unsent();
      db.prepare("UPDATE f13_period SET completed_via = ? WHERE period = '2026-09-30'").run(via);
      expect(sent(db), via).toBe(0);
    }
    const resolved = unsent();
    resolved.prepare("UPDATE f13_period SET completed_via = 'resolution' WHERE period = '2026-09-30'").run();
    expect(sent(resolved)).toBe(1); // a resolution inside the window is allowed (plan 8.1)
  });
  it("the newest filing is older than 14 days", () => {
    const db = unsent();
    expect(sent(db, LIVE, T("2026-11-25"))).toBe(0);
    expect(sent(db, LIVE, T("2026-11-24"))).toBe(1); // exactly 14 days
  });
  it("the quarter ended more than 120 days ago", () => {
    const edge = scenario({ notify: null, filedAt: "2027-01-28", now: "2027-01-28" }); // exactly 120 days after 2026-09-30
    expect(sent(edge, LIVE, T("2027-01-28"))).toBe(1);
    const late = scenario({ notify: null, filedAt: "2027-01-29", now: "2027-01-29" });
    expect(summaryGate(late, investorId(late), "2026-09-30", { now: T("2027-01-29"), trigger: "poll", mock: false }).reasons.join()).toMatch(/120 days/);
    expect(sent(late, LIVE, T("2027-01-29"))).toBe(0);
  });
  it("mode off, investor disabled, nothing listed", () => {
    const a = unsent();
    mode(a, "off");
    expect(sent(a)).toBe(0);
    const b = unsent();
    b.prepare("UPDATE investor SET enabled = 0").run();
    expect(sent(b)).toBe(0);
    const c = unsent();
    c.prepare("UPDATE f13_change SET in_summary = 0 WHERE period = '2026-09-30'").run();
    c.prepare("UPDATE f13_change SET split_ratio = NULL WHERE period = '2026-09-30'").run();
    expect(sent(c)).toBe(0);
    expect(summaryGate(c, investorId(c), "2026-09-30", { now: POLL_NOW, trigger: "poll", mock: false }).reasons).toContain("no listed changes (shown on the Investor page only)");
  });
  it("the gate lists every failing reason", () => {
    const db = unsent();
    db.prepare("UPDATE f13_period SET diff_final = 0, completed_via = 'migration' WHERE period = '2026-09-30'").run();
    const g = summaryGate(db, investorId(db), "2026-09-30", { now: T("2027-03-01"), trigger: "refresh", mock: true });
    expect(g.allowed).toBe(false);
    expect(g.reasons.length).toBeGreaterThanOrEqual(6);
  });
  it("an eligible, unsent period plus a pin (trigger refresh) -> no summary row", () => {
    vi.stubEnv("DATA_MODE", "live");
    const db = unsent();
    expect(sent(db, { mock: false, trigger: "refresh" })).toBe(0);
    pinCusip(db, "111111101", "THTA", POLL_NOW, { confirm: true });
    addExclusion(db, "sample-activist", "THTA", POLL_NOW);
    removeExclusion(db, "sample-activist", { cik: "0009000777" });
    expect(rows(db)).toEqual([]);
    expect(period(db).summary_sent_at).toBeNull();
  });
});

const BETA = "222222201";
const setChange = (db: Db, cusip: string, set: string, p = "2026-09-30") => db.prepare(`UPDATE f13_change SET ${set} WHERE investor_id = ? AND period = ? AND cusip = ?`).run(investorId(db), p, cusip);
const AMEND = (accession: string, filedAt = "2026-11-20"): NotifyContext => ({ mock: false, trigger: "poll", cause: { accession, filedAt, period: "2026-09-30" } });
const AMEND_NOW = T("2026-11-21");

describe("summary text (plan 8.3)", () => {
  it("title, lines largest value change first, split-adjusted lines, footer and the sec.gov URL", () => {
    const db = scenario({ notify: null });
    const b = buildSummary(db, investorId(db), "2026-09-30", "off")!;
    expect(b.title).toBe("Sample Activist LP (synthetic) · 13F Q3 2026 · 2 new, 2 added, 1 trimmed, 2 exited");
    expect(b.body.split("\n")).toEqual([
      "Trimmed: GAMMA HARBOR INC −80K sh (−40%)",
      "Exited: DELTA MILL CO (was 9.4%)",
      "New: EPSILON NEW LTD 70K sh ($700K, 8.3% of portfolio)",
      "New: THETA NEW NAME HOLDINGS INC 60K sh ($660K, 7.9% of portfolio)",
      "Added: BETA ORCHARD CORP +50K sh (+50%)",
      "Exited: THETA OLD NAME CORP (was 5.9%)",
      "Split-adjusted: ZETA SPLIT INC 10-for-1, unchanged",
      "Split-adjusted: ETA REVERSE INC 1-for-20, unchanged (CUSIP changed)",
      "Added: IOTA DUAL HOLDINGS INC +2K sh (+20%)",
      "As of 2026-09-30, filed 2026-11-10. Past positions from public filings, not recommendations.",
    ]);
    expect(b.url).toBe("https://www.sec.gov/Archives/edgar/data/9999001/N1/N-1-index.htm");
    expect(b.priority).toBe(0);
  });

  it("every line carries its note in short form: CUSIP changed, split-adjusted, check: possible split", () => {
    const db = scenario({ notify: null });
    setChange(db, BETA, "split_ratio = '2-for-1'");
    setChange(db, "333333301", "note = 'share count ×0.60; price suggests 1-for-2 split; check'");
    setChange(db, "555555501", "note = 'CUSIP changed'");
    const body = buildSummary(db, investorId(db), "2026-09-30")!.body;
    expect(body).toContain("Added: BETA ORCHARD CORP +50K sh (+50%) (split-adjusted 2-for-1)");
    expect(body).toContain("Trimmed: GAMMA HARBOR INC −80K sh (−40%) (check: possible split)");
    expect(body).toContain("New: EPSILON NEW LTD 70K sh ($700K, 8.3% of portfolio) (CUSIP changed)");
    expect(shortNote({ note: "CUSIP changed; share count ×2 (possible split; check)", splitRatio: null })).toBe("CUSIP changed, check: possible split");
    expect(shortNote({ note: null, splitRatio: null })).toBeNull();
    expect(body.length).toBeLessThanOrEqual(LIMITS.message);
  });

  it("a correction line carries the note of its new state: old → new (note)", () => {
    const db = scenario();
    setChange(db, BETA, "shares_change = '63000', shares_change_pct = '63.0000', split_ratio = '2-for-1'");
    queueF13Notifications(db, investorId(db), AMEND("A-9"), AMEND_NOW);
    expect(JSON.parse(rows(db)[1].payload).body).toContain("added +50K sh (+50%) → added +63K sh (+63%) (split-adjusted 2-for-1)");
  });

  it("the last line uses the base report date, and the newest NEW HOLDINGS date when one was merged", () => {
    const db = scenario({ notify: null });
    expect(buildSummary(db, investorId(db), "2026-09-30")!.body).toContain("As of 2026-09-30, filed 2026-11-10. Past");
    put(db, "synthetic_hra_new_holdings", "NH-1", "2026-11-25", { now: "2026-11-26", period: "09-30-2026" });
    const b = buildSummary(db, investorId(db), "2026-09-30")!;
    expect(b.body).toContain("As of 2026-09-30, filed 2026-11-10, amended 2026-11-25. Past");
  });

  it("the not-final gate reason names the cause: previous period filer_missing with the filer, or this period waiting n of m", () => {
    const db = scenario({ notify: null });
    const id = investorId(db);
    db.prepare("UPDATE f13_period SET diff_final = 0 WHERE period = '2026-09-30'").run();
    db.prepare("UPDATE f13_period SET status = 'filer_missing' WHERE period = '2026-06-30'").run();
    db.prepare("UPDATE investor_filer SET label = 'Old Filer Inc' WHERE filer_cik = '0009999001'").run();
    db.prepare("INSERT INTO f13_filer_issue (investor_id, period, filer_cik, kind, detail_json, detected_at) VALUES (?, '2026-06-30', '0009999001', '13f_missing', '{}', 't')").run(id);
    const reasons = summaryGate(db, id, "2026-09-30", { now: POLL_NOW, trigger: "poll", mock: false }).reasons.join("\n");
    expect(reasons).toContain("diff is not final: previous period 2026-06-30 is filer_missing (13F missing from Old Filer Inc)");
    expect(correctionGate(db, id, "2026-09-30", { now: POLL_NOW, trigger: "poll", mock: false }).reasons.join()).toContain("previous period 2026-06-30 is filer_missing (13F missing from");
    db.prepare("UPDATE f13_period SET status = 'complete' WHERE period = '2026-06-30'").run();
    db.prepare("UPDATE f13_period SET status = 'waiting', expected_filers_json = '[\"0009999001\",\"0009999012\"]' WHERE period = '2026-09-30'").run();
    expect(summaryGate(db, id, "2026-09-30", { now: POLL_NOW, trigger: "poll", mock: false }).reasons.join("\n")).toMatch(/diff is not final: period 2026-09-30 is waiting \(1 of 2 filers filed\)/);
  });

  it("excluded issuers are diffed but never listed or counted in the summary", () => {
    const db = scenario({ notify: null });
    setChange(db, BETA, "excluded = 1, in_summary = 0");
    const b = buildSummary(db, investorId(db), "2026-09-30")!;
    expect(b.body).not.toContain("BETA");
    expect(b.title).toContain("1 added");
  });

  it("not_reported is never listed", () => {
    const db = scenario({ notify: null });
    setChange(db, "444444401", "kind = 'not_reported', in_summary = 0");
    expect(buildSummary(db, investorId(db), "2026-09-30")!.body).not.toContain("DELTA MILL");
  });

  it("the portfolio hint: off = nothing, flag = a star, detail = held directly / via funds; booleans only", () => {
    const db = scenario({ notify: null });
    db.prepare("UPDATE f13_position SET issuer_cik = '0009123456' WHERE cusip = ?").run(BETA);
    db.prepare("UPDATE f13_position SET issuer_cik = '0009123457' WHERE cusip = '555555501'").run();
    db.prepare("INSERT INTO company (cik, ticker, name, in_direct, in_funds, added_at) VALUES ('0009123456', 'BETA', 'Beta', 1, 0, 't'), ('0009123457', 'EPS', 'Eps', 0, 1, 't')").run();
    const line = (hint: "off" | "flag" | "detail", start: string) => buildSummary(db, investorId(db), "2026-09-30", hint)!.body.split("\n").find((l) => l.includes(start))!;
    expect(line("off", "BETA")).toBe("Added: BETA ORCHARD CORP +50K sh (+50%)");
    expect(line("flag", "BETA")).toBe("Added: BETA ORCHARD CORP ★ +50K sh (+50%)");
    expect(line("detail", "BETA")).toBe("Added: BETA ORCHARD CORP (held directly) +50K sh (+50%)");
    expect(line("detail", "EPSILON")).toContain("(held via funds)");
    expect(buildSummary(db, investorId(db), "2026-09-30", "detail")!.body).not.toMatch(/\$[\d.]+[MK]? (of|in) your/);
  });

  it("stays inside the Pushover limits with many long lines: largest first, '+N smaller changes' and the footer last", () => {
    const db = scenario({ notify: null });
    const inv = investorId(db);
    const ins = db.prepare(
      `INSERT INTO f13_change (investor_id, period, cusip, prev_period, kind, shares_prev, shares_now, shares_change, value_now, pct_now, excluded, in_summary)
       VALUES (?, '2026-09-30', ?, '2026-06-30', 'new', NULL, '1000', '1000', ?, '1.0000', 0, 1)`,
    );
    for (let i = 0; i < 80; i++) {
      const cusip = `9${String(i).padStart(5, "0")}101`;
      ins.run(inv, cusip, String(1_000_000 + i));
      db.prepare("INSERT INTO f13_position (investor_id, period, cusip, cusip6, name_of_issuer, shares, value_usd, pct_of_portfolio, sources_json) VALUES (?, '2026-09-30', ?, ?, ?, '1000', '1', '1.0', '[]')").run(inv, cusip, cusip.slice(0, 6), `N${i} A VERY LONG COMPANY NAME HOLDINGS INTERNATIONAL`);
    }
    const b = buildSummary(db, inv, "2026-09-30", "off")!;
    expect(b.title.length).toBeLessThanOrEqual(LIMITS.title);
    expect(b.body.length).toBeLessThanOrEqual(LIMITS.message);
    expect(b.url!.length).toBeLessThanOrEqual(LIMITS.url);
    const lines = b.body.split("\n");
    expect(lines.at(-1)).toMatch(/^As of 2026-09-30, filed 2026-11-10\. Past positions/);
    expect(lines.at(-2)).toMatch(/^\+\d+ smaller changes on the Investor page$/);
    expect(lines[0]).toContain("N79 "); // the largest value change first
  });

  it("compact share counts", () => {
    expect([compactShares("2100000"), compactShares("-400000"), compactShares("950"), compactShares("1500000000"), compactShares("1250")]).toEqual(["2.1M", "400K", "950", "1.5B", "1.3K"]);
  });
});

describe("corrections (plan 5, 8.3)", () => {
  it("an item whose shares change moved -> one correction listing only the changed line, old -> new; a repeat sends nothing", () => {
    const db = scenario();
    const before = period(db).summary_items_json;
    setChange(db, BETA, "shares_change = '60000', shares_change_pct = '60.0000'");
    expect(queueF13Notifications(db, investorId(db), AMEND("A-2"), AMEND_NOW)).toBe(1);
    const r = rows(db);
    expect(r).toHaveLength(2);
    expect(r[1].key).toBe(`f13:corr:${investorId(db)}:2026-09-30:A-2`);
    const p = JSON.parse(r[1].payload);
    expect(p.title).toBe("Sample Activist LP (synthetic) · 13F Q3 2026 · corrected (amendment filed 2026-11-20)");
    expect(p.body.split("\n")).toEqual([
      "BETA ORCHARD CORP: added +50K sh (+50%) → added +60K sh (+60%)",
      "As of 2026-09-30, filed 2026-11-10. Past positions from public filings, not recommendations.",
    ]);
    expect(period(db).corrected_at).toBe(AMEND_NOW.toISOString());
    expect(period(db).summary_items_json).not.toBe(before);
    expect(queueF13Notifications(db, investorId(db), AMEND("A-2"), AMEND_NOW)).toBe(0);
    expect(rows(db)).toHaveLength(2);
  });

  it("a kind change, an item that appears and one that disappears", () => {
    const db = scenario();
    setChange(db, BETA, "kind = 'trimmed', shares_change = '-1000', shares_change_pct = '-1.0000'");
    setChange(db, "555555501", "in_summary = 0, kind = 'unchanged'"); // EPSILON no longer listed
    db.prepare("UPDATE f13_change SET in_summary = 1 WHERE period = '2026-09-30' AND cusip = 'A1B2C3101'").run(); // an unchanged row becomes listed
    queueF13Notifications(db, investorId(db), AMEND("A-3"), AMEND_NOW);
    const lines = JSON.parse(rows(db)[1].payload).body.split("\n");
    expect(lines).toContain("BETA ORCHARD CORP: added +50K sh (+50%) → trimmed −1K sh (−1%)");
    expect(lines.find((l: string) => l.startsWith("EPSILON"))).toBe("EPSILON NEW LTD: new 70K sh → not listed");
    expect(lines.some((l: string) => l.endsWith("not listed → unchanged"))).toBe(true); // the newly listed row
  });

  it("a pin or recompute that only bumps version -> no correction", () => {
    const db = scenario();
    db.prepare("UPDATE f13_period SET version = version + 1 WHERE period = '2026-09-30'").run();
    expect(queueF13Notifications(db, investorId(db), AMEND("A-4"), AMEND_NOW)).toBe(0);
    refreshF13(db, investorId(db), "2026-09-30", { via: "poll", now: AMEND_NOW, notify: AMEND("A-4") }); // a real recompute with the same items
    expect(rows(db)).toHaveLength(1);
  });

  it("trigger refresh (a pin, CUSIP or exclusion change) may correct a sent summary", () => {
    const db = scenario();
    setChange(db, BETA, "shares_change = '61000', shares_change_pct = '61.0000'");
    expect(queueF13Notifications(db, investorId(db), { mock: false, trigger: "refresh" }, AMEND_NOW)).toBe(1);
    expect(rows(db)[1].key).toMatch(/^f13:corr:\d+:2026-09-30:set:[0-9a-f]{12}$/); // no accession or resolution id: a hash of the new item set
    expect(JSON.parse(rows(db)[1].payload).title).toBe("Sample Activist LP (synthetic) · 13F Q3 2026 · corrected");
  });

  it("a resolution id keys the correction", () => {
    const db = scenario();
    setChange(db, BETA, "shares_change = '62000', shares_change_pct = '62.0000'");
    queueF13Notifications(db, investorId(db), { mock: false, trigger: "resolution", cause: { id: "retired:0009999001:2026-06-30" } }, AMEND_NOW);
    expect(rows(db)[1].key).toBe(`f13:corr:${investorId(db)}:2026-09-30:retired:0009999001:2026-06-30`);
  });

  it("holds while the diff is not final: nothing now, and the recompute that makes it final again sends it (if items differ)", () => {
    const db = scenario();
    const before = period(db).summary_items_json;
    setChange(db, BETA, "shares_change = '63000', shares_change_pct = '63.0000'");
    db.prepare("UPDATE f13_period SET diff_final = 0 WHERE period = '2026-09-30'").run(); // e.g. a backfill made the previous quarter incomplete
    expect(correctionGate(db, investorId(db), "2026-09-30", { now: AMEND_NOW, trigger: "poll", mock: false }).reasons.join()).toMatch(/not final/);
    expect(queueF13Notifications(db, investorId(db), AMEND("A-5"), AMEND_NOW)).toBe(0);
    expect(period(db).summary_items_json).toBe(before); // what was sent is untouched
    expect(period(db).corrected_at).toBeNull();
    db.prepare("UPDATE f13_period SET diff_final = 1 WHERE period = '2026-09-30'").run();
    expect(queueF13Notifications(db, investorId(db), AMEND("A-6"), AMEND_NOW)).toBe(1);
    expect(JSON.parse(rows(db)[1].payload).body).toContain("added +63K sh (+63%)");
    // Held and then final with the same items as were sent: nothing.
    const db2 = scenario();
    db2.prepare("UPDATE f13_period SET diff_final = 0 WHERE period = '2026-09-30'").run();
    expect(queueF13Notifications(db2, investorId(db2), AMEND("A-5"), AMEND_NOW)).toBe(0);
    db2.prepare("UPDATE f13_period SET diff_final = 1 WHERE period = '2026-09-30'").run();
    expect(queueF13Notifications(db2, investorId(db2), AMEND("A-6"), AMEND_NOW)).toBe(0);
  });

  it("only within two quarters of the latest quarter end; older periods never send", () => {
    const within = scenario();
    setChange(within, BETA, "shares_change = '64000', shares_change_pct = '64.0000'");
    expect(queueF13Notifications(within, investorId(within), AMEND("A-7"), T("2027-02-01"))).toBe(1); // latest quarter 2026-12-31: oldest allowed 2026-06-30
    const old = scenario();
    setChange(old, BETA, "shares_change = '64000', shares_change_pct = '64.0000'");
    expect(queueF13Notifications(old, investorId(old), AMEND("A-7"), T("2027-07-01"))).toBe(0); // latest 2027-06-30: oldest allowed 2026-12-31
    expect(correctionGate(old, investorId(old), "2026-09-30", { now: T("2027-07-01"), trigger: "poll", mock: false }).reasons.join()).toMatch(/older than 2 quarters/);
  });

  it("mock, mode off, a disabled investor, and a period never summarized -> nothing", () => {
    for (const make of [
      () => { const d = scenario(); setChange(d, BETA, "shares_change = '1'"); return [d, { mock: true, trigger: "poll" as const }] as const; },
      () => { const d = scenario(); setChange(d, BETA, "shares_change = '1'"); mode(d, "off"); return [d, LIVE] as const; },
      () => { const d = scenario(); setChange(d, BETA, "shares_change = '1'"); d.prepare("UPDATE investor SET enabled = 0").run(); return [d, LIVE] as const; },
    ]) {
      const [d, ctx] = make();
      expect(queueF13Notifications(d, investorId(d), ctx, AMEND_NOW)).toBe(0);
    }
    const unsent = scenario({ notify: null });
    expect(correctionGate(unsent, investorId(unsent), "2026-09-30", { now: AMEND_NOW, trigger: "poll", mock: false }).reasons).toContain("no summary was sent for this period");
  });

  it("an amendment to the previous quarter corrects the next quarter's summary too (changed period and the one after)", () => {
    const db = scenario();
    // Pretend Q4 exists and was summarized from a diff against Q3; an amendment of Q3 changes Q4's item.
    db.prepare("INSERT INTO f13_period (investor_id, period, status, diff_final, completed_via, completed_at, summary_sent_at, summary_items_json, version) VALUES (?, '2026-12-31', 'complete', 1, 'poll', 't', 't', ?, 1)").run(
      investorId(db), JSON.stringify([{ cusip: "ZZ0000001", name: "ZED CO", ticker: null, kind: "added", sharesChange: "10", sharesChangePct: "10.0000", splitRatio: null }]),
    );
    db.prepare("INSERT INTO f13_change (investor_id, period, cusip, prev_period, kind, shares_prev, shares_now, shares_change, shares_change_pct, excluded, in_summary) VALUES (?, '2026-12-31', 'ZZ0000001', '2026-09-30', 'added', '100', '120', '20', '20.0000', 0, 1)").run(investorId(db));
    db.prepare("INSERT INTO f13_position (investor_id, period, cusip, cusip6, name_of_issuer, shares, value_usd, pct_of_portfolio, sources_json) VALUES (?, '2026-12-31', 'ZZ0000001', 'ZZ0000', 'ZED CO', '120', '1', '1.0', '[]')").run(investorId(db));
    const n = queueF13Notifications(db, investorId(db), { ...AMEND("A-8"), cause: { accession: "A-8", filedAt: "2026-11-20", period: "2026-09-30" } }, T("2027-01-15"), ["2026-09-30", "2026-12-31"]);
    expect(n).toBe(1);
    const last = rows(db).at(-1)!;
    expect(last.period).toBe("2026-12-31");
    expect(JSON.parse(last.payload).title).toContain("after Q3 2026 amendment filed 2026-11-20");
  });

  it("diffItems compares kind, shares change and shares change % only", () => {
    const a = { cusip: "C", name: "N", ticker: null, kind: "added", sharesChange: "1", sharesChangePct: "1.0", splitRatio: null };
    expect(diffItems([a], [{ ...a, name: "Renamed", ticker: "X", splitRatio: "2-for-1" }])).toEqual([]);
    expect(diffItems([a], [{ ...a, kind: "trimmed" }])).toHaveLength(1);
    const db = scenario();
    expect(buildCorrection(db, investorId(db), "2026-09-30")).toBeNull(); // nothing differs from what was sent
  });
});

describe("what never queues", () => {
  it("no notify option (backfill path, sample seed, migration, startup, daily tick): nothing, even for an eligible period", () => {
    const none = scenario({ notify: null });
    expect(rows(none)).toEqual([]);
    const backfill = scenario({ notify: null, via: "backfill" });
    expect(rows(backfill)).toEqual([]);
    refreshAllF13(none, { via: "migration", now: POLL_NOW });
    refreshAllF13(none, { via: "backfill", now: POLL_NOW });
    refreshF13(none, investorId(none), undefined, { via: "poll", now: POLL_NOW });
    expect(none.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
    expect(period(none).summary_sent_at).toBeNull();
  });
});
