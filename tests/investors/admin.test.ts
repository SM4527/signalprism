import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addExclusion, addInvestor, confirmCusip, parseFilers, pinCusip, removeExclusion, setInvestorEnabled, updateInvestor } from "@/lib/investors/admin";
import { isExcluded } from "@/lib/investors/excluded";
import { resolveExclusions } from "@/lib/investors/seed";
import { pollAll } from "@/lib/poll/poll-all";
import { FormError } from "@/lib/form-action";
import { FakeSec, NOW_ISO, testClient } from "../poll/fake-sec";
import { ACTIVIST_CIK, NOW, SMPLX_CIK, notifications, setupInvestorDb } from "./helpers";

const ok = { slug: "acme-capital", displayName: "Acme Capital", style: "activist", filers: [{ cik: "0001234567", label: "Acme Capital LP" }] };

describe("addInvestor and updateInvestor", () => {
  it("adds an investor with its filers and a fresh cursor (backfill pending)", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    expect(db.prepare("SELECT slug, display_name, style, enabled FROM investor").get()).toEqual({ slug: "acme-capital", display_name: "Acme Capital", style: "activist", enabled: 1 });
    expect(db.prepare("SELECT filer_cik, label FROM investor_filer").all()).toEqual([{ filer_cik: "0001234567", label: "Acme Capital LP" }]);
    expect(db.prepare("SELECT filer_cik, backfill_done, last_polled_at FROM filer_cursor").all()).toEqual([{ filer_cik: "0001234567", backfill_done: 0, last_polled_at: null }]);
  });

  it.each([
    ["a short CIK", { ...ok, filers: [{ cik: "1234567", label: null }] }, /exactly 10 digits/],
    ["a non-numeric CIK", { ...ok, filers: [{ cik: "000123456X", label: null }] }, /exactly 10 digits/],
    ["no filers", { ...ok, filers: [] }, /at least one filer/],
    ["a bad slug", { ...ok, slug: "Acme Capital" }, /slug/],
    ["a blank name", { ...ok, displayName: "  " }, /display name/],
    ["a repeated CIK", { ...ok, filers: [{ cik: "0001234567", label: null }, { cik: "0001234567", label: null }] }, /twice/],
  ])("rejects %s and saves nothing", (_n, input, msg) => {
    const db = setupInvestorDb([]);
    expect(() => addInvestor(db, input, NOW)).toThrow(FormError);
    expect(() => addInvestor(db, input, NOW)).toThrow(msg);
    expect(db.prepare("SELECT count(*) FROM investor").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM investor_filer").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM filer_cursor").pluck().get()).toBe(0);
  });

  it("rejects a taken slug and a filer CIK that belongs to another investor", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    expect(() => addInvestor(db, ok, NOW)).toThrow(/taken/);
    expect(() => addInvestor(db, { ...ok, slug: "other" }, NOW)).toThrow(/another investor/);
  });

  it("parses the filers textarea: one CIK per line, optional label", () => {
    expect(parseFilers("0001234567 Acme Capital LP\n\n 0007654321 \r\n")).toEqual([
      { cik: "0001234567", label: "Acme Capital LP" }, { cik: "0007654321", label: null },
    ]);
  });

  it("an edit that adds a filer resets only that filer's cursor; removing a filer keeps its stored filings", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    db.prepare("UPDATE filer_cursor SET backfill_done = 1, last_polled_at = 't'").run();
    updateInvestor(db, { ...ok, displayName: "Acme Capital II", filers: [...ok.filers, { cik: "0007654321", label: "Founder" }] });
    expect(db.prepare("SELECT display_name FROM investor").pluck().get()).toBe("Acme Capital II");
    expect(db.prepare("SELECT filer_cik, backfill_done FROM filer_cursor ORDER BY filer_cik").all()).toEqual([
      { filer_cik: "0001234567", backfill_done: 1 }, { filer_cik: "0007654321", backfill_done: 0 },
    ]);
    updateInvestor(db, { ...ok, filers: [{ cik: "0007654321", label: "Founder" }] });
    expect(db.prepare("SELECT filer_cik FROM investor_filer").pluck().all()).toEqual(["0007654321"]);
    expect(() => updateInvestor(db, { ...ok, slug: "nope" })).toThrow(/unknown/);
  });

  it("disabling and enabling only flips the flag", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    db.prepare("UPDATE filer_cursor SET backfill_done = 1").run();
    setInvestorEnabled(db, "acme-capital", false);
    expect(db.prepare("SELECT enabled FROM investor").pluck().get()).toBe(0);
    setInvestorEnabled(db, "acme-capital", true);
    expect(db.prepare("SELECT enabled FROM investor").pluck().get()).toBe(1);
    expect(db.prepare("SELECT backfill_done FROM filer_cursor").pluck().get()).toBe(1);
    expect(() => setInvestorEnabled(db, "nope", true)).toThrow(FormError);
  });
});

describe("exclusions", () => {
  it("adds by ticker (resolved), by CUSIP (resolved via cusip_map), and lists an unknown one as unresolved; each is removable", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    const id = db.prepare("SELECT id FROM investor").pluck().get() as number;
    expect(addExclusion(db, "acme-capital", " smplx ", NOW)).toBe("resolved");
    expect(isExcluded(db, id, SMPLX_CIK)).toBe(true);

    db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('OTHR', '0000000042', 'Other Inc', 't')").run();
    db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES ('123456', '0000000042', 'OTHR', 'manual', 1, 't')").run();
    expect(addExclusion(db, "acme-capital", "123456789", NOW)).toBe("resolved");
    expect(db.prepare("SELECT added_by FROM investor_excluded_issuer WHERE issuer_cik = '0000000042'").pluck().get()).toBe("cusip");

    expect(addExclusion(db, "acme-capital", "NOPE", NOW)).toBe("unresolved");
    expect(db.prepare("SELECT source_value FROM investor_exclusion_unresolved").pluck().all()).toEqual(["NOPE"]);

    removeExclusion(db, "acme-capital", { cik: SMPLX_CIK });
    removeExclusion(db, "acme-capital", { value: "NOPE" });
    expect(isExcluded(db, id, SMPLX_CIK)).toBe(false);
    expect(db.prepare("SELECT count(*) FROM investor_exclusion_unresolved").pluck().get()).toBe(0);
    expect(() => removeExclusion(db, "acme-capital", { value: "NOPE" })).toThrow(/no such/);
  });

  it("an unresolved CUSIP exclusion resolves once the CUSIP is pinned", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    expect(addExclusion(db, "acme-capital", "999999109", NOW)).toBe("unresolved");
    pinCusip(db, "999999109", "SMPLX", NOW);
    expect(db.prepare("SELECT issuer_cik, added_by FROM investor_excluded_issuer").get()).toEqual({ issuer_cik: SMPLX_CIK, added_by: "cusip" });
    expect(db.prepare("SELECT count(*) FROM investor_exclusion_unresolved").pluck().get()).toBe(0);
  });

  it("rejects an empty or odd value, and an unknown investor", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    expect(() => addExclusion(db, "acme-capital", "  ", NOW)).toThrow(FormError);
    expect(() => addExclusion(db, "acme-capital", "A B;", NOW)).toThrow(FormError);
    expect(() => addExclusion(db, "nope", "SMPLX", NOW)).toThrow(/unknown/);
  });
});

describe("pinCusip and confirmCusip", () => {
  it("pins a CUSIP to a ticker from the ticker map (manual, confirmed) over a name guess", () => {
    const db = setupInvestorDb([]);
    db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES ('999999', '0000000001', 'OLD', 'name', 0, 't')").run();
    pinCusip(db, "999999109", "smplx", NOW);
    expect(db.prepare("SELECT issuer_cik, ticker, source, confirmed FROM cusip_map WHERE cusip6 = '999999'").get()).toEqual({ issuer_cik: SMPLX_CIK, ticker: "SMPLX", source: "manual", confirmed: 1 });
  });

  it("rejects an unknown ticker, an empty ticker and a non-CUSIP", () => {
    const db = setupInvestorDb([]);
    expect(() => pinCusip(db, "999999109", "ZZZZ", NOW)).toThrow(/not in SEC's current ticker list \(delisted, renamed or a fund\?\)/);
    expect(() => pinCusip(db, "999999109", " ", NOW)).toThrow(FormError);
    expect(() => pinCusip(db, "12", "SMPLX", NOW)).toThrow(/not a CUSIP/);
    expect(db.prepare("SELECT count(*) FROM cusip_map").pluck().get()).toBe(0);
  });

  it("confirms a name match, and only a name match", () => {
    const db = setupInvestorDb([]);
    db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES ('999999', ?, 'SMPLX', 'name', 0, 't')").run(SMPLX_CIK);
    confirmCusip(db, "999999", NOW);
    expect(db.prepare("SELECT confirmed, source FROM cusip_map").get()).toEqual({ confirmed: 1, source: "name" });
    expect(() => confirmCusip(db, "999999", NOW)).not.toThrow();
    expect(() => confirmCusip(db, "000000", NOW)).toThrow(FormError);
  });
});

describe("a new investor from the screen is backfilled without pushes (fake SEC)", () => {
  const fake = new FakeSec();
  beforeAll(() => fake.start());
  afterAll(() => fake.stop());
  const now = new Date(NOW_ISO);
  const add = { slug: "from-screen", displayName: "From the screen", style: null, filers: [{ cik: ACTIVIST_CIK, label: "Sample Activist LP" }] };
  async function poll(db: ReturnType<typeof setupInvestorDb>) {
    const r = await pollAll(db, testClient().client, fake.urls, now);
    if (r === "paused") throw new Error("paused");
    return r;
  }
  const reset = () => {
    fake.rules = [];
    fake.requests = [];
    fake.bodies.clear();
  };

  it("first poll backfills and never pushes; disable then enable neither re-backfills nor pushes", async () => {
    reset();
    const db = setupInvestorDb([]);
    addInvestor(db, add, now);
    expect(db.prepare("SELECT backfill_done FROM filer_cursor").pluck().get()).toBe(0);

    const first = await poll(db);
    expect(first.filingsNew).toBeGreaterThan(0);
    expect(db.prepare("SELECT count(*) FROM signal WHERE investor_id IS NOT NULL").pluck().get()).toBeGreaterThan(0);
    expect(db.prepare("SELECT count(*) FROM signal WHERE investor_id IS NOT NULL AND historical = 0").pluck().get()).toBe(0);
    expect(db.prepare("SELECT backfill_done FROM filer_cursor").pluck().get()).toBe(1);
    expect(notifications(db)).toEqual([]);

    setInvestorEnabled(db, "from-screen", false);
    fake.requests = [];
    const off = await poll(db);
    expect(off).toEqual({ filingsNew: 0, signalsNew: 0, errors: 0 });
    expect(fake.requests).toEqual([]); // a disabled investor is not polled

    setInvestorEnabled(db, "from-screen", true);
    const again = await poll(db);
    expect(again).toEqual({ filingsNew: 0, signalsNew: 0, errors: 0 }); // nothing re-fetched: all accessions are known
    expect(fake.requests).toHaveLength(1); // the list only
    expect(notifications(db)).toEqual([]);
    expect(db.prepare("SELECT backfill_done FROM filer_cursor").pluck().get()).toBe(1);
  });

  it("a filer added to an existing investor backfills on its own and never pushes, and leaves the other filer alone", async () => {
    reset();
    const db = setupInvestorDb([]);
    addInvestor(db, add, now);
    await poll(db);
    const stored = db.prepare("SELECT count(*) FROM filing").pluck().get();

    updateInvestor(db, { ...add, filers: [...add.filers, { cik: "0009999002", label: "Second filer" }] });
    expect(db.prepare("SELECT filer_cik, backfill_done FROM filer_cursor ORDER BY filer_cik").all()).toEqual([
      { filer_cik: ACTIVIST_CIK, backfill_done: 1 }, { filer_cik: "0009999002", backfill_done: 0 },
    ]);
    // The new filer's list is the same fixture list served for its CIK: every accession is already stored (dedup), nothing pushes.
    fake.bodies.set("/submissions/CIK0009999002.json", fake.bodies.get(`/submissions/CIK${ACTIVIST_CIK}.json`) ?? JSON.stringify({ filings: { recent: { accessionNumber: [], filingDate: [], form: [], primaryDocument: [] } } }));
    await poll(db);
    expect(db.prepare("SELECT backfill_done FROM filer_cursor WHERE filer_cik = '0009999002'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM filing").pluck().get()).toBe(stored);
    expect(notifications(db)).toEqual([]);
  });
});

describe("exclusions fall back to a followed issuer's own ticker", () => {
  it("resolves a ticker that is not in ticker_map through company.ticker of a followed issuer", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    const id = db.prepare("SELECT id FROM investor").pluck().get() as number;
    db.prepare("INSERT INTO company (cik, ticker, name, active, in_followed, added_at) VALUES ('0009700001', 'IRWP', 'Ironwood', 0, 1, 't')").run();
    expect(addExclusion(db, "acme-capital", "irwp", NOW)).toBe("resolved");
    expect(db.prepare("SELECT issuer_cik, added_by, source_value FROM investor_excluded_issuer WHERE investor_id = ?").get(id)).toEqual({ issuer_cik: "0009700001", added_by: "ticker", source_value: "IRWP" });
    expect(isExcluded(db, id, "0009700001")).toBe(true);
    expect(db.prepare("SELECT count(*) FROM investor_exclusion_unresolved").pluck().get()).toBe(0);
  });

  it("does not match a company that is not followed, or one whose 'ticker' is just its CIK", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    db.prepare("INSERT INTO company (cik, ticker, name, active, in_followed, added_at) VALUES ('0009700002', 'WATCH', 'Watched', 1, 0, 't')").run();
    db.prepare("INSERT INTO company (cik, ticker, name, active, in_followed, added_at) VALUES ('970000003', '970000003', 'No ticker', 0, 1, 't')").run();
    expect(addExclusion(db, "acme-capital", "WATCH", NOW)).toBe("unresolved");
    expect(addExclusion(db, "acme-capital", "970000003", NOW)).toBe("unresolved");
  });

  it("an earlier unresolved entry resolves on the next pass once the issuer is followed", () => {
    const db = setupInvestorDb([]);
    addInvestor(db, ok, NOW);
    expect(addExclusion(db, "acme-capital", "IRWP", NOW)).toBe("unresolved");
    db.prepare("INSERT INTO company (cik, ticker, name, active, in_followed, added_at) VALUES ('0009700001', 'IRWP', 'Ironwood', 0, 1, 't')").run();
    expect(resolveExclusions(db, NOW)).toBe(1);
  });
});
