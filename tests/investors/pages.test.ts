import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import InvestorPage from "@/app/investors/[slug]/page";
import InvestorsPage from "@/app/investors/page";
import SignalsPage from "@/app/page";
import RulesPage from "@/app/rules/page";
import StatusPage from "@/app/status/page";
import TickerPage from "@/app/ticker/[ticker]/page";
import { seedInvestorRouteDb } from "../mcp/helpers";

vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

/** Server-render the pages against the sample data, without a browser or a server. */
let db: Awaited<ReturnType<typeof seedInvestorRouteDb>>;
beforeAll(async () => {
  // The sample's 13F quarters and filing ages follow today's date: pinned, so the assertions below hold on any day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  db = await seedInvestorRouteDb();
});
afterAll(() => vi.useRealTimers());

const html = async (page: unknown, props: unknown) => renderToStaticMarkup(await (page as (p: unknown) => Promise<React.ReactElement>)(props));
const sp = (q: Record<string, string> = {}) => ({ searchParams: Promise.resolve(q), params: Promise.resolve({}) });

describe("Investors page", () => {
  it("lists the six investors with CIKs, the enabled toggle, 13F period and open stakes", async () => {
    const out = await html(InvestorsPage, sp());
    expect(out.match(/data-testid="investor-row"/g)).toHaveLength(6); // B5b: sample-splits added
    expect(out).toContain("Sample Activist LP (synthetic)");
    expect(out).toContain("0009999001");
    expect(out).toContain('aria-label="Disable sample-activist"');
    expect(out).toContain('name="filers"'); // add and edit forms
  });

  it("shows resolved exclusions, unresolved ones (flagged), and the CUSIP review lists", async () => {
    const out = await html(InvestorsPage, sp());
    expect(out).toContain('data-testid="exclusion"');
    expect(out).toContain("SMPLX");
    expect(out).toContain('data-testid="unresolved-exclusion"'); // Icahn's tickers are not in the sample ticker map
    expect(out).toContain("unresolved exclusion");
    expect(out).toContain('data-testid="unresolved-cusips"');
    expect(out).toContain('data-testid="name-matches"');
  });

  it("has the section anchors the forms redirect to, a return field on Pin and Override, and a Dismiss button", async () => {
    const out = await html(InvestorsPage, sp());
    for (const id of ["unresolved", "name-matches", "investor-sample-activist"]) expect(out).toContain(`id="${id}"`);
    expect(out).toContain('name="return" value="#unresolved"');
    expect(out).toContain('name="return" value="#name-matches"');
    expect(out).toMatch(/aria-label="Dismiss [0-9A-Z]{6}"/);
  });

  it("shows the confirmation panel for a pin whose names differ, and none when they match or nothing is pending", async () => {
    const mismatch = await html(InvestorsPage, sp({ pin: "98999X104", ticker: "ACMR", return: "unresolved" }));
    expect(mismatch).toContain('data-testid="pin-confirm"');
    expect(mismatch).toContain("Save anyway");
    expect(mismatch).toContain("13F name:");
    expect(await html(InvestorsPage, sp())).not.toContain('data-testid="pin-confirm"');
  });

  it("shows the message from a form action", async () => {
    expect(await html(InvestorsPage, sp({ msg: "Not saved: slug is taken" }))).toContain("Not saved: slug is taken");
  });
});

describe("Investor page", () => {
  const page = (slug: string) => html(InvestorPage, { params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });

  it("shows stakes, trades with a Sell badge, 13F holdings and the markers", async () => {
    const out = await page("sample-activist");
    expect(out).toContain('data-testid="stake-row"');
    expect(out).toContain('data-testid="trade-row"');
    expect(out).toContain("Excluded");
    expect(out).toContain('data-testid="holding-row"');
    expect(out).toContain("not a recommendation"); // 13F disclaimer
  });

  it("notes a NEW HOLDINGS amendment that is stored but not applied, only for the investor that has one", async () => {
    const id = db.prepare("SELECT id FROM investor WHERE slug = 'sample-activist'").pluck().get() as number;
    const f = db.prepare("SELECT period_of_report FROM f13_filing WHERE investor_id = ? AND is_latest = 1").pluck().get(id) as string;
    db.prepare("DELETE FROM f13_holding WHERE f13_filing_id IN (SELECT id FROM f13_filing WHERE amendment_type = 'NEW HOLDINGS' AND investor_id = ?)").run(id);
    db.prepare("DELETE FROM f13_filing WHERE amendment_type = 'NEW HOLDINGS' AND investor_id = ?").run(id);
    expect(await page("sample-activist")).not.toContain("new-holdings-note");
    db.prepare(
      `INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, amendment_type, applied, is_latest, doc_url, created_at)
       VALUES ('NH-1', ?, '0009999001', ?, '2026-12-01', 'NEW HOLDINGS', 0, 0, 'u', 't')`,
    ).run(id, f);
    expect(await page("sample-activist")).toContain('data-testid="new-holdings-note"');
  });

  it("an unknown slug is a 404", async () => {
    await expect(page("nope")).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK|NOT_FOUND/);
  });
});

describe("Ticker page", () => {
  it("shows the Big investors card with the Excluded mark for an excluded pair", async () => {
    const out = await html(TickerPage, { params: Promise.resolve({ ticker: "SMPLX" }), searchParams: Promise.resolve({}) });
    expect(out).toContain('data-testid="big-investors"');
    expect(out).toContain("Excluded");
  });

  it("the Class B ticker page lists the Class A signal of the same company (MRDX-B shows MRDX-A's buy), with a formatted price and the remarks title", async () => {
    for (const symbol of ["MRDX-B", "MRDX-A"]) {
      const out = await html(TickerPage, { params: Promise.resolve({ ticker: symbol }), searchParams: Promise.resolve({}) });
      expect(out, symbol).toContain("Reyes Imani");
      expect(out, symbol).toContain("$701,428.58");
      expect(out, symbol).toContain("(COO)");
      expect(out, symbol).not.toContain("See Remarks");
    }
  });

  it("BFLD's card is a non-excluded 13F holding (the screenshot)", async () => {
    const out = await html(TickerPage, { params: Promise.resolve({ ticker: "BFLD" }), searchParams: Promise.resolve({}) });
    expect(out).toContain('data-testid="big-investors"');
    expect(out).toContain("13F as of");
    expect(out).not.toContain("Excluded");
  });

  it("a ticker with no company row but a followed 13F holding shows the not-on-watch-list note and the card", async () => {
    const row = db
      .prepare(
        `SELECT t.ticker FROM cusip_map m JOIN ticker_map t ON t.cik = m.issuer_cik
         JOIN f13_holding h ON h.cusip6 = m.cusip6 JOIN f13_filing f ON f.id = h.f13_filing_id AND f.is_latest = 1
         WHERE NOT EXISTS (SELECT 1 FROM company c WHERE c.cik = m.issuer_cik) ORDER BY t.ticker LIMIT 1`,
      )
      .get() as { ticker: string } | undefined;
    expect(row).toBeDefined();
    const out = await html(TickerPage, { params: Promise.resolve({ ticker: row!.ticker }), searchParams: Promise.resolve({}) });
    expect(out).toContain('data-testid="not-on-watchlist"');
    expect(out).toContain('data-testid="big-investors"');
    expect(out).not.toContain('data-testid="ticker-signal"');
  });

  it("has no card for a company no followed investor touches", async () => {
    const out = await html(TickerPage, { params: Promise.resolve({ ticker: "HLCM" }), searchParams: Promise.resolve({}) });
    expect(out).not.toContain('data-testid="big-investors"');
  });
});

describe("Signals page", () => {
  it("defaults to the watch list and offers the Source filter; investors and all widen it", async () => {
    const def = await html(SignalsPage, sp({ days: "400" }));
    expect(def).toContain('aria-label="Source"');
    expect(def).not.toContain("Investor buy");
    const inv = await html(SignalsPage, sp({ days: "400", source: "investor" }));
    expect(inv).toContain("Investor buy");
    expect(await html(SignalsPage, sp({ days: "400", source: "all" }))).toContain("Investor buy");
  });

  it("Watched only is a live checkbox for the watch list, and a disabled one with an explanation for Investors and All", async () => {
    const live = await html(SignalsPage, sp({ days: "400" }));
    expect(live).toContain('<input type="checkbox" name="watched" checked="" value="1"/> Watched only');
    expect(live).not.toContain("watched-disabled");
    for (const source of ["investor", "all"]) {
      const out = await html(SignalsPage, sp({ days: "400", source }));
      expect(out).toContain('data-testid="watched-disabled"');
      expect(out).toContain('title="Applies to the watch-list source only');
      expect(out).toMatch(/<input type="checkbox" disabled=""[^>]*aria-label="Watched only"/);
    }
  });

  it("the screenshot URL (score 8+, best first, watch list) is four signals with the badged BFLD one in them", async () => {
    const out = await html(SignalsPage, sp({ days: "365", min: "8", sort: "score", source: "watchlist" }));
    expect(out).toContain("4 signals");
    expect(out.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*BFLD(?:(?!<\/tr>)[\s\S])*superinvestor-badge/)).not.toBeNull();
  });

  it("the Superinvestor badge carries the investor names and basis in its tooltip", async () => {
    const out = await html(SignalsPage, sp({ days: "400" }));
    const m = out.match(/data-testid="superinvestor-badge" title="([^"]+)"/);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/Sample Activist LP \(synthetic\): 13F \d{4}-\d{2}-\d{2}|: 13D/);
  });
});

describe("Rules and Status pages", () => {
  it("Rules has the Investor alerts section with the three settings", async () => {
    const out = await html(RulesPage, sp());
    expect(out).toContain('data-testid="investor-alerts-form"');
    for (const name of ["investorF4MinValue", "investor13daMinPp", "investor13gMode", "investor13fSummaryMode"]) expect(out).toContain(`name="${name}"`);
  });

  it("Status lists Form 4 parse errors and filer parse errors separately, each labelled", async () => {
    const out = await html(StatusPage, sp());
    const filings = db.prepare("SELECT count(*) FROM filing WHERE parse_error IS NOT NULL").pluck().get();
    const filers = db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get();
    expect(filings).toBe(2);
    expect(filers).toBe(3);
    expect(out).toContain(`Parse errors (${filings})`);
    expect(out).toContain(`Filer parse errors (${filers})`);
    expect(out.match(/<ul[^>]*data-testid="parse-errors"[^>]*>[\s\S]*?<\/ul>/)![0].match(/<li/g)).toHaveLength(2);
    expect(out.match(/<ul[^>]*data-testid="filer-parse-errors"[^>]*>[\s\S]*?<\/ul>/)![0]).toContain("Sample Activist LP (synthetic)");
  });

  it("the sample has unresolved CUSIPs to pin", async () => {
    // 2 of sample-activist + 6 of sample-splits (B5b; its seventh position is mapped by hand to a made-up CIK and excluded)
    expect(await html(InvestorsPage, sp())).toMatch(/Unresolved CUSIPs \(8\)/);
  });

  it("Status has the followed-investors counts and the filer polls", async () => {
    const out = await html(StatusPage, sp());
    for (const id of ["investors-followed", "investors-new-stakes", "investors-new-13f", "investors-parse-errors", "investors-unresolved-cusips", "investors-unresolved-exclusions", "filer-polls"]) {
      expect(out, id).toContain(`data-testid="${id}"`);
    }
  });
});
