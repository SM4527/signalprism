import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import InvestorPage from "@/app/investors/[slug]/page";
import InvestorsPage from "@/app/investors/page";
import { POST as ignore } from "@/app/api/investors/f13/ignore/route";
import { POST as retire } from "@/app/api/investors/f13/retire/route";
import { POST as update } from "@/app/api/investors/update/route";
import { changeWords, grouped, latestChangesText, pctWords, shareMove, sharesMove, statusLine, usdWords } from "@/lib/f13-words";
import { chipOf, filerLineFor, openFlags, optionRows, pageChanges, f13ParseWarnings } from "@/lib/queries/f13-changes";
import { seedInvestorRouteDb } from "../mcp/helpers";

vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const html = async (page: unknown, props: unknown) => renderToStaticMarkup(await (page as (p: unknown) => Promise<React.ReactElement>)(props));
const sp = (q: Record<string, string> = {}, params: Record<string, string> = {}) => ({ searchParams: Promise.resolve(q), params: Promise.resolve(params) });
const investorPage = (q: Record<string, string> = {}) => html(InvestorPage, sp(q, { slug: "sample-activist" }));

/** A fresh sample database each test: the route handlers read the process-wide connection, so it is replaced. */
let db: Awaited<ReturnType<typeof seedInvestorRouteDb>>;
beforeEach(async () => {
  // The sample's quarters follow today's date: pin it so the Q2/Q3 2026 assertions hold on any day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  (globalThis as { __signalprismDb?: unknown }).__signalprismDb = undefined;
  db = await seedInvestorRouteDb();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const id = () => db.prepare("SELECT id FROM investor WHERE slug = 'sample-activist'").pluck().get() as number;
const periodRow = (p: string) => db.prepare("SELECT status, diff_final AS final FROM f13_period WHERE investor_id = ? AND period = ?").get(id(), p) as { status: string; final: number };
const post = (route: (r: Request) => Promise<Response>, fields: Record<string, string>, headers: Record<string, string> = { host: "127.0.0.1:8500" }) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return route(new Request("http://127.0.0.1:8500/x", { method: "POST", body: form, headers }));
};
const location = (r: Response) => decodeURIComponent(r.headers.get("location") ?? "");

describe("wording helpers", () => {
  it("numbers are grouped as strings, signs use a real minus, and a missing value is a dash", () => {
    expect(grouped("1500000")).toBe("1,500,000");
    expect(grouped("-80000")).toBe("\u221280,000");
    expect(grouped(null)).toBe("—");
    expect(usdWords("2100000")).toBe("$2,100,000");
    expect(pctWords("50.0000")).toBe("+50.0%");
    expect(pctWords("-40")).toBe("\u221240.0%");
    expect(pctWords(null)).toBe("—");
    expect(shareMove("7.4321", "8.3")).toBe("7.4% → 8.3%");
    expect(shareMove(null, "8.3")).toBe("— → 8.3%");
    expect(sharesMove("100000", "150000")).toBe("100,000 → 150,000");
  });

  it("the change in words, from the kind and the shares change", () => {
    expect(changeWords({ kind: "new", sharesChange: "70000" })).toBe("new position");
    expect(changeWords({ kind: "added", sharesChange: "50000" })).toBe("added 50,000 sh");
    expect(changeWords({ kind: "trimmed", sharesChange: "-80000" })).toBe("trimmed 80,000 sh");
    expect(changeWords({ kind: "exited", sharesChange: null })).toBe("exited");
    expect(changeWords({ kind: "not_reported", sharesChange: null })).toBe("not reported");
    expect(changeWords({ kind: "unchanged", sharesChange: "0" })).toBe("unchanged");
  });

  it("the status line: complete, partly filed n of m, 13F missing from X, no earlier 13F", () => {
    const f = (state: string, label = "A") => ({ label, state });
    expect(statusLine({ status: "complete", deadline: null, filers: [f("filed"), f("reported_elsewhere", "B")] })).toBe("Complete: 2 of 2 filers filed");
    expect(statusLine({ status: "waiting", deadline: "2026-11-16", filers: [f("filed"), f("waiting", "B")] })).toBe("Partly filed: 1 of 2 filers, due 2026-11-16");
    expect(statusLine({ status: "filer_missing", deadline: null, filers: [f("filed"), f("missing", "Old Filer")] })).toBe("13F missing from Old Filer");
    expect(statusLine({ status: "no_previous", deadline: null, filers: [] })).toMatch(/^No earlier 13F on file/);
    expect(statusLine({ status: "complete", deadline: null, filers: [f("filed"), f("retired", "B")] })).toBe("Complete: 1 of 1 filers filed");
  });

  it("the Investors list cell: counts, not reported, and the status when there is no diff", () => {
    const q = (p: string) => `Q${Math.ceil(Number(p.slice(5, 7)) / 3)} ${p.slice(0, 4)}`;
    const counts = { new: 2, added: 0, trimmed: 1, exited: 0, notReported: 3 };
    expect(latestChangesText({ period: "2026-09-30", counts }, q, null)).toBe("Q3 2026: 2 new, 1 trimmed, 3 not reported");
    expect(latestChangesText({ period: "2026-09-30", counts: { ...counts, new: 0, trimmed: 0, notReported: 0 } }, q, null)).toBe("Q3 2026: no position changes");
    expect(latestChangesText(null, q, { period: "2026-12-31", status: "waiting" })).toBe("Q4 2026: waiting for filers");
    expect(latestChangesText(null, q, { period: "2026-03-31", status: "no_previous" })).toBe("Q1 2026: no earlier 13F");
    expect(latestChangesText(null, q, null)).toBe("none");
  });

  it("chipOf reads only the known kinds; anything else is All", () => {
    expect(chipOf("added")).toBe("added");
    expect(chipOf("not_reported")).toBe("not_reported");
    for (const bad of ["ADDED", "x", "", undefined, ["added"]]) expect(chipOf(bad)).toBe("all");
  });

  it("filerLineFor prefills the CIK and name, or asks for the CIK when only a file number is known", () => {
    expect(filerLineFor({ name: "Made Up Partners LP", cik: "0009999777", fileNumber: "028-1" })).toBe("0009999777 Made Up Partners LP");
    expect(filerLineFor({ name: "Made Up Partners LP", cik: null, fileNumber: "028-1" })).toBe("(10-digit CIK needed) Made Up Partners LP (13F file no. 028-1)");
    expect(filerLineFor({ name: "", cik: null, fileNumber: null })).toBe("(10-digit CIK needed) Unnamed manager");
  });
});

describe("pageChanges", () => {
  it("defaults to the newest quarter with a diff, falls back from an unknown one, and filters by chip", () => {
    const d = pageChanges(db, id(), undefined, undefined)!;
    expect(d).toMatchObject({ period: "2026-09-30", previousPeriod: "2026-06-30", final: false, chip: "all" });
    expect(d.periods).toEqual(["2026-09-30", "2026-06-30"]);
    expect(pageChanges(db, id(), "2026-06-30", "added")!).toMatchObject({ period: "2026-06-30", chip: "added" });
    expect(pageChanges(db, id(), "2025-12-31", "x")!).toMatchObject({ period: "2026-09-30", chip: "all" }); // not stored
    expect(pageChanges(db, id(), "2026-03-31", undefined)!.period).toBe("2026-09-30"); // stored but no diff (no earlier 13F)
    const added = pageChanges(db, id(), undefined, "added")!;
    expect(added.items.every((i) => i.kind === "added")).toBe(true);
    expect(added.matching).toBe(added.counts.added);
    expect(added.view.status).toBe("complete");
  });

  it("null when the investor has no diff at all", () => {
    const other = db.prepare("SELECT id FROM investor WHERE slug <> 'sample-activist' LIMIT 1").pluck().get() as number;
    expect(pageChanges(db, other, undefined, undefined)).toBeNull();
  });

  it("optionRows and f13ParseWarnings read what the 13F stored, nothing is counted from them", () => {
    expect(Array.isArray(optionRows(db, id()))).toBe(true);
    db.prepare("UPDATE f13_filing SET parse_warning = '1 row with unknown putCall skipped' WHERE investor_id = ? AND id = (SELECT max(id) FROM f13_filing WHERE investor_id = ?)").run(id(), id());
    expect(f13ParseWarnings(db, id())).toHaveLength(1);
    expect(f13ParseWarnings(db, id())[0]).toMatchObject({ warning: "1 row with unknown putCall skipped" });
  });
});

describe("Investor page: changes card", () => {
  it("shows the heading, not-final marker, status line, chips with counts, picker and rows above the holdings", async () => {
    const out = await investorPage();
    expect(out).toContain("Changes in Q3 2026 vs Q2 2026");
    expect(out).toContain('data-testid="f13-not-final"');
    expect(out).toContain("Complete: 2 of 2 filers filed");
    expect(out).toMatch(/not final: previous period 2026-06-30 is filer_missing \(13F missing from Sample Activist Capital Inc/);
    for (const c of ["new", "added", "trimmed", "exited", "unchanged", "all"]) expect(out).toContain(`data-testid="change-chip-${c}"`);
    expect(out).not.toContain('data-testid="change-chip-not_reported"'); // only when there are some
    expect(out).toMatch(/New 6/);
    expect(out).toContain('data-testid="period-picker"');
    expect(out).toContain("/investors/sample-activist?period=2026-06-30#f13-changes");
    expect(out.match(/data-testid="change-row"/g)).toHaveLength(8);
    expect(out.indexOf('data-testid="f13-changes"')).toBeLessThan(out.indexOf('data-testid="f13"'));
    expect(out).toContain("amended 2026-11-28"); // the holdings header
  });

  it("?kind=added lists only added rows; a bad kind or period reads as the default", async () => {
    const out = await investorPage({ kind: "added" });
    expect(out.match(/data-kind="added"/g)).toHaveLength(1);
    expect(out).not.toContain('data-kind="new"');
    const bad = await investorPage({ kind: "nope", period: "1999-12-31" });
    expect(bad.match(/data-testid="change-row"/g)).toHaveLength(8);
  });

  it("an older quarter: its own status line (13F missing from the old filer) and diff", async () => {
    const out = await investorPage({ period: "2026-06-30" });
    expect(out).toContain("Changes in Q2 2026 vs Q1 2026");
    expect(out).toContain("13F missing from Sample Activist Capital Inc");
    expect(out).toContain("newer than the holdings below"); // the holdings are as of the current quarter, not this one
  });

  it("states the sent summary and the correction dates, the value-units flag, and not_reported rows greyed with their own chip", async () => {
    db.prepare("UPDATE f13_period SET summary_sent_at = '2026-11-12T15:00:00Z', corrected_at = '2026-11-21T15:00:00Z', flags_json = ? WHERE investor_id = ? AND period = '2026-09-30'").run(JSON.stringify([{ kind: "value_units", label: "Sample Activist LP" }]), id());
    db.prepare("UPDATE f13_change SET kind = 'not_reported', in_summary = 0 WHERE investor_id = ? AND period = '2026-09-30' AND kind = 'exited'").run(id());
    const out = await investorPage();
    expect(out).toContain("summary sent 2026-11-12");
    expect(out).toContain("corrected 2026-11-21");
    expect(out).toContain('data-testid="f13-value-units"');
    expect(out).toContain('data-testid="change-chip-not_reported"');
    expect(out).toContain("not reported");
  });

  it("final diff: no not-final marker", async () => {
    db.prepare("UPDATE f13_period SET diff_final = 1 WHERE investor_id = ? AND period = '2026-09-30'").run(id());
    expect(await investorPage()).not.toContain('data-testid="f13-not-final"');
  });

  it("lists Options and other rows (not counted) and the parse warning where set", async () => {
    db.prepare("UPDATE f13_filing SET parse_warning = '1 row with unknown putCall skipped' WHERE investor_id = ? AND is_latest = 1").run(id());
    const out = await investorPage();
    expect(out).toContain('data-testid="f13-options"');
    expect(out).toContain("Options and other rows (not counted)");
    expect(out).toContain('data-testid="f13-warnings"');
    expect(out).toContain("1 row with unknown putCall skipped");
  });

  it("an investor with no diff shows no changes card", async () => {
    const out = await html(InvestorPage, sp({}, { slug: "pershing-square" }));
    expect(out).not.toContain('data-testid="f13-changes"');
  });
});

describe("Investors page: latest changes and flags", () => {
  it("has the Latest changes column with counts and the not final marker", async () => {
    const out = await html(InvestorsPage, sp());
    expect(out).toContain("Latest changes");
    expect(out).toContain("Q3 2026: 6 new, 1 added, 1 exited");
    expect(out).toMatch(/not final/);
  });

  it("shows the open flag with its two buttons and the period in the label", async () => {
    const out = await html(InvestorsPage, sp());
    expect(out).toContain('data-testid="f13-flag"');
    expect(out).toContain("13F missing from Sample Activist Capital Inc");
    expect(out).toContain("Retired for 13F from 2026-06-30");
    expect(out).toContain("Ignore for this period");
    expect(out).toContain('action="/api/investors/f13/retire"');
    expect(out).toContain('action="/api/investors/f13/ignore"');
  });

  it("an unfollowed manager's flag offers Add filer, which only prefills the Edit form (nothing saved)", async () => {
    db.prepare("INSERT INTO f13_filer_issue (investor_id, filer_cik, period, kind, detail_json, detected_at) VALUES (?, '0009999001', '2026-09-30', 'reported_by_unfollowed', ?, 't')").run(
      id(), JSON.stringify({ label: "Sample Activist LP", managers: [{ name: "Wholly Made Up Partners LP", cik: "0009999777", fileNumber: "028-77777" }] }),
    );
    const flags = openFlags(db, id()).filter((f) => f.kind === "reported_by_unfollowed");
    expect(flags[0].managers).toEqual([{ name: "Wholly Made Up Partners LP", cik: "0009999777", fileNumber: "028-77777" }]);
    const out = await html(InvestorsPage, sp());
    expect(out).toContain('data-testid="add-filer"');
    expect(out).toContain("addfiler=sample-activist&amp;line=0009999777%20Wholly%20Made%20Up%20Partners%20LP#investor-sample-activist");
    expect(out).not.toContain("0009999777 Wholly Made Up Partners LP</textarea>"); // not prefilled until the link is followed
    const prefilled = await html(InvestorsPage, sp({ addfiler: "sample-activist", line: "0009999777 Wholly Made Up Partners LP" }));
    expect(prefilled).toContain("0009999777 Wholly Made Up Partners LP</textarea>");
    expect(prefilled).toMatch(/<details open=""><summary[^>]*>Edit name, style and filers/);
    expect(db.prepare("SELECT count(*) FROM investor_filer WHERE filer_cik = '0009999777'").pluck().get()).toBe(0);
  });
});

describe("flag routes", () => {
  it("Retire from 2026-06-30: the flag closes, Q2 becomes complete and Q3 final", async () => {
    expect(periodRow("2026-06-30")).toEqual({ status: "filer_missing", final: 0 });
    const r = await post(retire, { slug: "sample-activist", filerCik: "0009999011", period: "2026-06-30" });
    expect(r.status).toBe(303);
    expect(location(r)).toContain("Retired 0009999011 for 13F from 2026-06-30.");
    expect(location(r)).toMatch(/#investor-sample-activist$/);
    expect(openFlags(db, id())).toEqual([]);
    expect(periodRow("2026-06-30")).toMatchObject({ status: "complete" });
    expect(periodRow("2026-09-30")).toEqual({ status: "complete", final: 1 });
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'f13'").pluck().get()).toBe(0); // mock: nothing queued
  });

  it("Ignore for this period closes the flag the same way", async () => {
    const r = await post(ignore, { slug: "sample-activist", filerCik: "0009999011", period: "2026-06-30" });
    expect(location(r)).toContain("Ignored 0009999011 for 2026-06-30.");
    expect(openFlags(db, id())).toEqual([]);
    expect(periodRow("2026-09-30")).toEqual({ status: "complete", final: 1 });
  });

  it("a bad period or an unknown filer is a message, not a crash, and changes nothing", async () => {
    expect(location(await post(retire, { slug: "sample-activist", filerCik: "0009999011", period: "2026-07-01" }))).toContain("Not saved: period must be a quarter end");
    expect(location(await post(ignore, { slug: "sample-activist", filerCik: "0000000000", period: "2026-06-30" }))).toContain("Not saved: unknown investor or filer");
    expect(openFlags(db, id())).toHaveLength(1);
  });

  it("loopback only: a request with a foreign Host is refused with 403 and nothing changes", async () => {
    const r = await post(retire, { slug: "sample-activist", filerCik: "0009999011", period: "2026-06-30" }, { host: "evil.example" });
    expect(r.status).toBe(403);
    expect(openFlags(db, id())).toHaveLength(1);
  });

  it("the route modules export POST only (no GET)", async () => {
    for (const m of [await import("@/app/api/investors/f13/retire/route"), await import("@/app/api/investors/f13/ignore/route")]) {
      expect(Object.keys(m).filter((k) => ["GET", "PUT", "PATCH", "DELETE"].includes(k))).toEqual([]);
      expect(typeof m.POST).toBe("function");
    }
  });

  it("saving the Edit form with the manager an open reported_by_unfollowed flag names closes that flag; another filer does not", async () => {
    // The sample has no notice behind this flag, so any save's own refresh closes it again: it is put back before each save.
    const flag = () =>
      db.prepare("INSERT INTO f13_filer_issue (investor_id, filer_cik, period, kind, detail_json, detected_at) VALUES (?, '0009999001', '2026-09-30', 'reported_by_unfollowed', ?, 't')").run(
        id(), JSON.stringify({ label: "Sample Activist LP", managers: [{ name: "Wholly Made Up Partners LP", cik: "0009999777", fileNumber: null }] }),
      );
    flag();
    const base = "0009999001 Sample Activist LP\n0009999011 Sample Activist Capital Inc (old filer, 13F moved)\n0009999012 Sample Activist Advisers LLC (second filer)";
    const edit = (filers: string) => post(update, { slug: "sample-activist", displayName: "Sample Activist LP (synthetic)", style: "activist", filers });
    const other = await edit(`${base}\n0009999555 Some Other LP`);
    expect(location(other)).toContain("Saved sample-activist.");
    expect(location(other)).not.toContain("flag that named the new filer");
    flag();
    const named = await edit(`${base}\n0009999555 Some Other LP\n0009999777 Wholly Made Up Partners LP`);
    expect(location(named)).toContain("The flag that named the new filer is closed");
    expect(db.prepare("SELECT resolution FROM f13_filer_issue WHERE kind = 'reported_by_unfollowed'").pluck().get()).toBe("added_filer");
    expect(db.prepare("SELECT label FROM investor_filer WHERE filer_cik = '0009999777'").pluck().get()).toBe("Wholly Made Up Partners LP");
  });
});
