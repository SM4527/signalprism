import { expect, test } from "@playwright/test";

test("ticker page shows a full Valuation card for a company with sample prices and facts", async ({ page }) => {
  await page.goto("/ticker/ACMR");
  const card = page.getByTestId("valuation-card");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("v-close")).toContainText("$");
  await expect(card.getByTestId("v-pe")).toContainText(/\d+\.\d/);
  await expect(card.getByTestId("v-vs-dma")).toContainText("%");
  await expect(card.getByTestId("v-eps")).toContainText("approx");
  await expect(card.getByTestId("valuation-source")).toContainText("mock");
  await expect(card.getByTestId("valuation-source")).toContainText("Not investment advice");
});

/** The number in a ratio cell such as "14.0" or "14.0x". */
const num = async (loc: import("@playwright/test").Locator) => Number(/\d+(\.\d+)?/.exec(await loc.innerText())![0]);

for (const ticker of ["ACMR", "IRBR", "HLFD"]) {
  test(`${ticker}: P/E now and P/E at the insider's price are plausible and within 25% of each other`, async ({ page }) => {
    await page.goto(`/ticker/${ticker}`);
    const card = page.getByTestId("valuation-card");
    const now = await num(card.getByTestId("v-pe"));
    const buy = await num(card.getByTestId("v-pe-buy"));
    expect(now).toBeGreaterThan(5);
    expect(now).toBeLessThan(40);
    expect(Math.abs(buy - now) / now).toBeLessThan(0.25);
  });
}

test("a real company with no sample prices says so instead of showing dashes", async ({ page }) => {
  await page.goto("/ticker/CAT");
  await expect(page.getByTestId("price-notice")).toHaveText("No sample price data");
  await expect(page.getByTestId("v-eps")).toBeVisible();
});

test("the P/E and vs-200-DMA columns are hidden by default and the choice survives a reload", async ({ page, context }) => {
  await context.clearCookies();
  await page.goto("/?days=365");
  await expect(page.getByTestId("signal-row").first()).toBeVisible();
  await expect(page.getByTestId("col-pe")).toHaveCount(0);
  await expect(page.getByTestId("col-dma")).toHaveCount(0);

  await page.getByTestId("column-toggle").getByLabel("P/E", { exact: true }).check();
  await expect(page.getByTestId("col-pe").first()).toBeVisible();
  await expect(page.getByTestId("col-dma")).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId("col-pe").first()).toBeVisible();
  await expect(page.getByLabel("P/E", { exact: true })).toBeChecked();

  await page.getByTestId("column-toggle").getByLabel("vs 200-DMA").check();
  await expect(page.getByTestId("col-dma").first()).toBeVisible();
  await page.getByTestId("column-toggle").getByLabel("P/E", { exact: true }).uncheck();
  await page.getByTestId("column-toggle").getByLabel("vs 200-DMA").uncheck();
  await expect(page.getByTestId("col-pe")).toHaveCount(0);
});

test("the P/E (buy) column is hidden by default, has its tooltip, and survives a reload", async ({ page, context }) => {
  await context.clearCookies();
  await page.goto("/?days=365");
  await expect(page.getByTestId("signal-row").first()).toBeVisible();
  await expect(page.getByTestId("col-pebuy")).toHaveCount(0);

  await page.getByTestId("column-toggle").getByLabel("P/E (buy)").check();
  await expect(page.getByTestId("col-pebuy").first()).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "P/E (buy)" })).toHaveAttribute("title", "Price the insider paid ÷ trailing EPS");
  await expect(page.getByTestId("col-pe")).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId("col-pebuy").first()).toBeVisible();
  await page.getByTestId("column-toggle").getByLabel("P/E (buy)").uncheck();
  await expect(page.getByTestId("col-pebuy")).toHaveCount(0);
});

test("status shows the price provider, key state and calls today, never a key", async ({ page }) => {
  await page.goto("/status");
  const s = page.getByTestId("enrichment-status");
  await expect(s.getByTestId("price-provider")).toHaveText("mock");
  await expect(s.getByTestId("price-key")).toHaveText(/yes|no/);
  await expect(s.getByTestId("price-calls")).toHaveText(/^\d+$/);
  await expect(page.getByTestId("enrichment-last-error")).toBeVisible();
});
