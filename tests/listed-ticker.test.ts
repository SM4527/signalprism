import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import SignalsPage from "@/app/page";
import TickerPage from "@/app/ticker/[ticker]/page";
import WatchlistPage from "@/app/watchlist/page";
import { getDb } from "@/lib/db";
import { displayTickers, pickPriceTicker } from "@/lib/enrich/price-ticker";
import { buildSignals, buildTicker, SignalsQuery } from "@/lib/mcp/build";
import { listWatchlist, resolveCompany } from "@/lib/queries/companies";
import { seedDefaults } from "@/lib/signals/rules";
import { removeTickers } from "@/lib/watchlist/watch";
import { upsertCompany } from "@/lib/store/companies";
import { ingestFiling } from "@/lib/ingest";
import { stubConfigEnv } from "./env";

vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const NOW = new Date("2026-12-03T15:00:00Z");
const TSM = "0001046179";

stubConfigEnv({ DB_PATH: ":memory:" });
const db = getDb(":memory:");
seedDefaults(db);
const map = db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES (?, ?, ?, ?)");
for (const [ticker, cik] of [["TSM", TSM], ["TSMWF", TSM], ["GOOG", "0001652044"], ["GOOGL", "0001652044"], ["BRK-A", "0001067983"], ["BRK-B", "0001067983"]]) {
  map.run(ticker, cik, "n", NOW.toISOString());
}
// ticker_exchange stays empty, as on an upgraded database.
for (const [cik, ticker] of [[TSM, "TSMWF"], ["0001652044", "GOOGL"], ["0001067983", "BRK-B"]]) {
  upsertCompany(db, { cik, ticker, name: `Co ${ticker}`, source: "in_manual" }, "2026-12-03");
}
const xml = `<?xml version="1.0"?><ownershipDocument><documentType>4</documentType><periodOfReport>2026-11-30</periodOfReport>
<issuer><issuerCik>${TSM}</issuerCik><issuerName>Made Up Foundry</issuerName><issuerTradingSymbol>TSMWF</issuerTradingSymbol></issuer>
<reportingOwner><reportingOwnerId><rptOwnerCik>0009100001</rptOwnerCik><rptOwnerName>Doe Jan</rptOwnerName></reportingOwnerId>
<reportingOwnerRelationship><isDirector>1</isDirector></reportingOwnerRelationship></reportingOwner>
<nonDerivativeTable><nonDerivativeTransaction><securityTitle><value>Common Shares</value></securityTitle>
<transactionDate><value>2026-11-30</value></transactionDate><transactionCoding><transactionCode>P</transactionCode></transactionCoding>
<transactionAmounts><transactionShares><value>10</value></transactionShares><transactionPricePerShare><value>100</value></transactionPricePerShare>
<transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></transactionAmounts>
<postTransactionAmounts><sharesOwnedFollowingTransaction><value>20</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
<ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
</nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`;
ingestFiling(db, { accession: "9999999999-26-000900", issuerCik: TSM, filedAt: "2026-12-01", xml }, { now: NOW });

const html = async (page: unknown, props: unknown) => renderToStaticMarkup(await (page as (p: unknown) => Promise<React.ReactElement>)(props));
const tickerPage = (ticker: string) => html(TickerPage, { params: Promise.resolve({ ticker }), searchParams: Promise.resolve({}) });

describe("the exchange-listed ticker on screen", () => {
  it("shows TSM for a stored TSMWF and leaves GOOGL and BRK-B alone", () => {
    const shown = Object.fromEntries(listWatchlist(db).map((c) => [c.ticker, c.displayTicker]));
    expect(shown).toEqual({ TSMWF: "TSM", GOOGL: "GOOGL", "BRK-B": "BRK-B" });
    expect(resolveCompany(db, "TSM")).toMatchObject({ ticker: "TSMWF", displayTicker: "TSM" });
  });

  it("the batch form agrees with pickPriceTicker and keeps a missing ticker null", () => {
    const got = displayTickers(db, [{ cik: TSM, ticker: "TSMWF" }, { cik: "0000000009", ticker: null }]);
    expect(got.get(TSM)).toBe(pickPriceTicker(db, TSM, "TSMWF"));
    expect(got.get("0000000009")).toBeNull();
  });

  it("opens the same ticker page from both symbols", async () => {
    for (const symbol of ["TSM", "TSMWF"]) {
      const out = await tickerPage(symbol);
      expect(out).toMatch(/<h1[^>]*>TSM<\/h1>/);
      expect(out).toContain("also TSMWF");
    }
    expect(await tickerPage("GOOGL")).not.toContain('data-testid="also-ticker"');
  });

  it("shows TSM on the Watchlist and Signals pages, with links and Remove on the right ticker", async () => {
    const watch = await html(WatchlistPage, { searchParams: Promise.resolve({}), params: Promise.resolve({}) });
    expect(watch).toMatch(/href="\/ticker\/TSMWF"[^>]*>TSM<\/a>/);
    expect(watch).toContain('value="TSMWF"');
    expect(watch).toContain("also TSMWF");
    expect(watch.indexOf(">BRK-B</a>")).toBeLessThan(watch.indexOf(">TSM</a>"));
    const signals = await html(SignalsPage, { searchParams: Promise.resolve({ days: "365" }), params: Promise.resolve({}) });
    expect(signals).toMatch(/href="\/ticker\/TSM"[^>]*>TSM<\/a>/);
  });

  it("does not change the API", () => {
    expect(buildTicker(db, "TSM", NOW)?.ticker).toBe("TSMWF");
    expect(buildSignals(db, SignalsQuery.parse({}), NOW).signals[0].ticker).toBe("TSMWF");
  });

  it("can still be removed from the Watchlist", () => {
    removeTickers(db, ["TSMWF"]);
    expect(listWatchlist(db).map((c) => c.ticker)).not.toContain("TSMWF");
  });
});
