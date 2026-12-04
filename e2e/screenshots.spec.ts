import { expect, test } from "@playwright/test";

/** README screenshots from the sample stack. Run with `npm run shots`; skipped in the normal e2e run. */
test.skip(!process.env.SHOTS, "set SHOTS=1 to capture screenshots");
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });

const pages = [
  { name: "valuation-card", path: "/ticker/ACMR", target: "valuation-card" },
  { name: "signals-columns", path: "/?days=365", columns: true, rows: 8 },
  { name: "signals", path: "/?days=365", rows: 8 },
  { name: "ticker", path: "/ticker/EVMD" },
  { name: "watchlist", path: "/watchlist", fullPage: true },
  { name: "rules", path: "/rules" },
  { name: "status", path: "/status" },
];

type Shot = { name: string; path: string; fullPage?: boolean; target?: string; columns?: boolean; rows?: number };

for (const { name, path, fullPage, target, columns, rows } of pages as Shot[]) {
  test(`screenshot ${name}`, async ({ page, context }) => {
    if (columns) await context.addCookies([{ name: "sp_cols", value: "pe,dma", url: "http://127.0.0.1:8500" }]);
    await page.goto(path);
    await expect(page.getByText("SAMPLE DATA")).toBeVisible();
    if (target) {
      await expect(page.getByTestId(target), `no enrichment snapshot for ${path.split("/").pop()}`).toBeVisible({ timeout: 10_000 });
      await page.getByTestId(target).screenshot({ path: `docs/screenshots/${name}.png` });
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
