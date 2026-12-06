import { expect, test } from "@playwright/test";

/** README screenshots from the sample stack. Run with `npm run shots`; skipped in the normal e2e run. */
test.skip(!process.env.SHOTS, "set SHOTS=1 to capture screenshots");
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });

const pages = [
  { name: "valuation-card", path: "/ticker/ACMR", target: "valuation-card" },
  { name: "signals-columns", path: "/?days=365", cookie: "pe,dma", rows: 8 },
  // Filed in last 365 days with both returns columns on: the default 30 days would show only "…". Full page, so the
  // aged signals (ok) below the recent ones (pending, unavailable) are all in the shot.
  { name: "signals-returns", path: "/?days=365", cookie: "r30,r90", fullPage: true, returnsCells: true },
  { name: "score-check", path: "/status", target: "score-check", within: "table" },
  { name: "signals", path: "/?days=365", rows: 8 },
  { name: "ticker", path: "/ticker/EVMD" },
  { name: "watchlist", path: "/watchlist", fullPage: true },
  { name: "rules", path: "/rules" },
  { name: "status", path: "/status" },
];

type Shot = { name: string; path: string; fullPage?: boolean; target?: string; cookie?: string; rows?: number; returnsCells?: boolean; within?: string };

for (const { name, path, fullPage, target, cookie, rows, returnsCells, within } of pages as Shot[]) {
  test(`screenshot ${name}`, async ({ page, context }) => {
    if (cookie) await context.addCookies([{ name: "sp_cols", value: cookie, url: "http://127.0.0.1:8500" }]);
    await page.goto(path);
    await expect(page.getByText("SAMPLE DATA")).toBeVisible();
    if (returnsCells) {
      // The shot must show all three kinds of cell, at both horizons.
      for (const id of ["col-ret30", "col-ret90"]) {
        const texts = (await page.getByTestId(id).allInnerTexts()).map((t) => t.trim());
        expect(texts.some((t) => /^[+-]\d+\.\d$|^0\.0$/.test(t)), `${id}: an ok cell`).toBe(true);
        expect(texts.some((t) => t === "…"), `${id}: a pending cell`).toBe(true);
        expect(texts.some((t) => t === "—"), `${id}: an unavailable cell`).toBe(true);
      }
    }
    if (target) {
      // `within` crops to an element inside the target (the Score check table, not the full-width card).
      const el = within ? page.getByTestId(target).locator(within) : page.getByTestId(target);
      await expect(el, `nothing to capture for ${path.split("/").pop()}`).toBeVisible({ timeout: 10_000 });
      await el.screenshot({ path: `docs/screenshots/${name}.png` });
    } else {
      if (rows) {
        // End the shot on a whole signal: each signal is two table rows (the data row and its score breakdown).
        const last = page.locator("tbody tr").nth(rows * 2 - 1);
        await last.scrollIntoViewIfNeeded();
        await page.evaluate(() => window.scrollTo(0, 0));
        const box = (await last.boundingBox())!;
        await page.setViewportSize({ width: 1440, height: Math.ceil(box.y + box.height) + 8 });
      }
      await page.screenshot({ path: `docs/screenshots/${name}.png`, fullPage });
    }
  });
}
