import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import TickerPage from "@/app/ticker/[ticker]/page";
import { getDb } from "@/lib/db";
import { ingestFiling } from "@/lib/ingest";
import { adsTag, adsTags } from "@/lib/queries/ads";
import { seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";
import { upsertCompany } from "@/lib/store/companies";
import { stubConfigEnv } from "./env";

stubConfigEnv({ DB_PATH: ":memory:" });
const db = getDb(":memory:");
seedDefaults(db);
seedSample(db, "2026-12-03");
upsertCompany(db, { cik: "0009000048", ticker: "BWCT", name: "Bellwether Circuits", source: "in_manual" }, "2026-12-03");
const xml = readFileSync(join(process.cwd(), "tests", "fixtures", "form4", "synthetic_ads_common_only.xml"), "utf8");
ingestFiling(db, { accession: "9999999999-26-000901", issuerCik: "0009000048", filedAt: "2026-11-13", xml });

const page = async (ticker: string) =>
  renderToStaticMarkup(await (TickerPage as (p: unknown) => Promise<React.ReactElement>)({ params: Promise.resolve({ ticker }), searchParams: Promise.resolve({}) }));

describe("ADS tag", () => {
  it.each([
    [["American Depositary Shares (TSM)"], "ADS"],
    [["american depositary receipt"], "ADS"],
    [["ADSs"], "ADS"],
    [["Common Stock ADR"], "ADS"],
    [["ADS", "Common Shares (2330.TW)"], "ADS + ordinary"],
    [["Common Shares (2330.TW)"], null],
    [["Ads Holdings Roads"], "ADS"],
    [["Broadsword Common Stock"], null],
  ])("%j is %s", (titles, tag) => {
    expect(adsTag(titles)).toBe(tag);
  });

  it("tags the signal built from the ADS line, not the ESPP common line beside it", async () => {
    expect([...adsTags(db, "0009000047").values()]).toEqual(["ADS"]);
    const out = await page("QZMWF");
    expect(out.match(/data-testid="ads-tag"/g)).toHaveLength(1);
  });

  it("ignores an ADS holding and footnote on a common-share buy", async () => {
    expect(adsTags(db, "0009000048").size).toBe(0);
    const out = await page("BWCT");
    expect(out).toContain('data-testid="ticker-signal"');
    expect(out).not.toContain('data-testid="ads-tag"');
  });
});
