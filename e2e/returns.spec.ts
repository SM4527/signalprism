import { expect, test } from "@playwright/test";

test("the returns columns are hidden by default, toggle on, and survive a reload", async ({ page, context }) => {
  await context.clearCookies();
  await page.goto("/?days=400");
  await expect(page.getByTestId("signal-row").first()).toBeVisible();
  await expect(page.getByTestId("col-ret30")).toHaveCount(0);
  await expect(page.getByTestId("col-ret90")).toHaveCount(0);

  const toggle = page.getByTestId("column-toggle");
  await toggle.getByLabel("30d vs SPY").check();
  await toggle.getByLabel("90d vs SPY").check();
  await expect(page.getByTestId("col-ret30").first()).toBeVisible();
  await expect(page.getByTestId("col-ret90").first()).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "30d vs SPY" })).toBeVisible();

  await page.reload();
  await expect(page.getByTestId("col-ret30").first()).toBeVisible();
  await expect(toggle.getByLabel("90d vs SPY")).toBeChecked();
});

test("ok, pending and unavailable cells read +x.x / … / — with a reason or date in the tooltip", async ({ page, context }) => {
  await context.clearCookies();
  await context.addCookies([{ name: "sp_cols", value: "r30,r90", url: "http://127.0.0.1:8500" }]);
  await page.goto("/?days=400&watched=0");
  const cells = page.getByTestId("col-ret30");
  await expect(cells.first()).toBeVisible();
  const texts = await cells.allInnerTexts();
  expect(texts.some((t) => /^[+-]\d+\.\d$|^0\.0$/.test(t.trim()))).toBe(true);
  expect(texts.some((t) => t.trim() === "…")).toBe(true);
  expect(texts.some((t) => t.trim() === "—")).toBe(true);
  const ok = cells.filter({ hasText: /^[+-]\d+\.\d$/ }).first();
  await expect(ok).toHaveAttribute("title", /price return.*dividends excluded/);
  await expect(cells.filter({ hasText: "…" }).first()).toHaveAttribute("title", /waiting for/); // dated vs first-close wording is checked in the next test
  await expect(cells.filter({ hasText: "—" }).first()).toHaveAttribute("title", /.+/);
  expect(texts.every((t) => !t.includes("-0.0"))).toBe(true);
});

test("a pending cell names its date when the base date is known, and the first close when it is not", async ({ page, context }) => {
  await context.addCookies([{ name: "sp_cols", value: "r30,r90", url: "http://127.0.0.1:8500" }]);
  await page.goto("/?days=400&watched=0");
  const pendingCells = page.getByTestId("col-ret30").filter({ hasText: "…" });
  await expect(pendingCells.first()).toBeVisible();
  const titles = await pendingCells.evaluateAll((els) => els.map((e) => e.getAttribute("title") ?? ""));
  // One pending cell has a known base date, the newest filing (filed after the benchmark's latest bar) has none yet.
  expect(titles.some((t) => /^waiting for \d{4}-\d{2}-\d{2}$/.test(t))).toBe(true);
  expect(titles.some((t) => t === "waiting for the first close after the filing")).toBe(true);
  expect(titles.every((t) => !t.includes("waiting for data"))).toBe(true);

  // The same two cases on the ticker page: ACMR has a dated wait, IRBR (the newest filing) has none yet.
  await page.goto("/ticker/ACMR");
  await expect(page.getByTestId("returns-line").filter({ hasText: /30d waiting for \d{4}-\d{2}-\d{2}/ }).first()).toBeVisible();
  await page.goto("/ticker/IRBR");
  await expect(page.getByTestId("returns-line").filter({ hasText: /first close after the filing/ }).first()).toBeVisible();
  await expect(page.getByTestId("returns-line").filter({ hasText: /waiting for the first close after the filing/ }).first()).toBeVisible();
});

test("the ACMR ticker page shows price return for the aged signal, with the pp value coloured", async ({ page }) => {
  await page.goto("/ticker/ACMR");
  const aged = page.getByTestId("returns-line").filter({ hasText: /30d [+-]?\d+\.\d% vs SPY/ }).filter({ hasText: /90d [+-]?\d+\.\d% vs SPY/ });
  await expect(aged.first()).toBeVisible();
  await expect(aged.first()).toContainText("dividends excluded");
  await expect(aged.first().getByTestId("returns-30-excess")).toHaveClass(/text-(emerald-400|red-400|muted-foreground)/);
});

test("the Status page shows the returns counts, the last run, SPY's latest bar and the Score check", async ({ page }) => {
  await page.goto("/status");
  const section = page.getByTestId("returns-status");
  await expect(section).toBeVisible();
  await expect(page.getByTestId("returns-counts-30")).toHaveText(/^\d+ \/ \d+ \/ \d+$/);
  await expect(page.getByTestId("returns-counts-90")).toHaveText(/^\d+ \/ \d+ \/ \d+$/);
  await expect(page.getByTestId("returns-bench-bar")).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
  // The sample's one fill is recorded as a script run, so there is a last run, not "none yet".
  await expect(page.getByTestId("returns-last-run")).toContainText(/script, .*ET, \d+ tickers, \d+ provider calls, stopped: done/);
  await expect(page.getByTestId("returns-last-run")).not.toContainText("none yet");

  const card = page.getByTestId("score-check");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("score-check-row")).toHaveCount(10); // 3 score bands, 2 cluster, 2 superinvestor, 2 role, All
  // The fourth aged sample filing lifts the All row to n >= 10 at 30 days: numbers, not "too few".
  const all = card.getByTestId("score-check-row").filter({ hasText: /^All/ });
  await expect(all).toContainText(/[+-]\d+\.\d pp/);
  await expect(all).toContainText(/\d+% \(\d+\/\d+\)/);
  await expect(card.getByTestId("too-few").first()).toHaveText("too few");
  await expect(card.getByTestId("too-few").first()).toHaveAttribute("colspan", "2");
  await expect(card.getByTestId("score-check-head-30")).toBeVisible();
  await expect(card.getByTestId("score-check-head-90")).toBeVisible();
  await expect(card).toContainText("Price return vs SPY from the first close after filing. Small samples; not a prediction.");
  await expect(page.getByText("not investment advice")).toBeVisible();
});
