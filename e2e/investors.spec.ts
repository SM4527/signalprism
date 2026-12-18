import { expect, test } from "@playwright/test";

const msg = (page: import("@playwright/test").Page) => page.getByTestId("investors-msg");

test("investors tab lists the sample investors with filers, 13F period and open stakes", async ({ page }) => {
  await page.goto("/investors");
  await expect(page.getByText("SAMPLE DATA")).toBeVisible();
  const rows = page.getByTestId("investor-row");
  await expect(rows).toHaveCount(6); // the five from 0.6.x and sample-splits (B5b)
  const sample = rows.filter({ hasText: "Sample Activist LP (synthetic)" });
  await expect(sample).toContainText("0009999001");
  await expect(sample).toContainText(/\d{4}-\d{2}-\d{2} \(filed/);
  await sample.getByRole("link", { name: "Sample Activist LP (synthetic)" }).click();
  await expect(page.getByTestId("stakes")).toBeVisible();
  await expect(page.getByTestId("trades")).toBeVisible();
  await expect(page.getByTestId("f13")).toContainText("As of");
});

test("an investor can be added (10-digit CIK enforced) and disabled", async ({ page }) => {
  const slug = `e2e-fund-${Date.now().toString(36)}`;
  await page.goto("/investors");
  const form = page.getByTestId("add-investor-form");
  await form.getByLabel("Slug").fill(slug);
  await form.getByLabel("Display name").fill("E2E Fund");
  await form.getByLabel("Filers").fill("12345 Too short");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(msg(page)).toContainText("exactly 10 digits");

  await form.getByLabel("Slug").fill(slug);
  await form.getByLabel("Display name").fill("E2E Fund");
  await form.getByLabel("Filers").fill("0009999777 E2E Fund LP");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(msg(page)).toContainText(`Added ${slug}`);
  const row = page.getByTestId("investor-row").filter({ hasText: "E2E Fund" });
  await expect(row).toContainText("0009999777");
  await row.getByRole("button", { name: `Disable ${slug}` }).click();
  await expect(msg(page)).toContainText(`${slug} disabled`);
  await expect(page.getByTestId("investor-row").filter({ hasText: "E2E Fund" }).getByRole("button", { name: `Enable ${slug}` })).toBeVisible();
});

test("an exclusion can be added by ticker, listed as unresolved when unknown, and removed", async ({ page }) => {
  await page.goto("/investors");
  const section = page.getByTestId("investor-admin").filter({ hasText: "Sample Activist LP (synthetic)" });
  await section.getByLabel("Exclude issuer for sample-activist").fill("IRWP");
  await section.getByRole("button", { name: "Exclude" }).click();
  await expect(msg(page)).toContainText("Excluded IRWP");
  const admin = () => page.getByTestId("investor-admin").filter({ hasText: "Sample Activist LP (synthetic)" });
  await expect(admin().getByTestId("exclusion").filter({ hasText: "IRWP" })).toBeVisible();

  await admin().getByLabel("Exclude issuer for sample-activist").fill("NOSUCHX");
  await admin().getByRole("button", { name: "Exclude" }).click();
  await expect(admin().getByTestId("unresolved-exclusion").filter({ hasText: "NOSUCHX" })).toContainText("unresolved exclusion");

  await admin().getByRole("button", { name: "Remove unresolved exclusion NOSUCHX from sample-activist" }).click();
  await expect(admin().getByTestId("unresolved-exclusion").filter({ hasText: "NOSUCHX" })).toHaveCount(0);
  await admin().getByRole("button", { name: "Remove exclusion IRWP from sample-activist" }).click();
  await expect(msg(page)).toContainText("Exclusion removed");
  await expect(admin().getByTestId("exclusion").filter({ hasText: "IRWP" })).toHaveCount(0);
  await expect(admin().getByTestId("exclusion").filter({ hasText: "SMPLX" })).toBeVisible(); // the seeded one stays
});

test("a CUSIP can be pinned to a ticker; an unknown ticker is refused", async ({ page }) => {
  await page.goto("/investors");
  // The sample 13Fs have eight CUSIPs no company matches: two of sample-activist (an ambiguous name and an unlisted one) and six of sample-splits.
  const unresolved = page.getByTestId("unresolved-cusip");
  await expect(unresolved).toHaveCount(8);
  const cusip = (await unresolved.first().locator("span.font-mono").first().innerText()).trim();
  // The ticker box has a datalist, so it is a combobox, not a textbox: find it by its label.
  await page.getByLabel(`Ticker for ${cusip}`).fill("ZZZZZZ");
  await unresolved.first().getByRole("button", { name: "Pin" }).click();
  await expect(msg(page)).toContainText("not in SEC's current ticker list");

  await page.getByLabel(`Ticker for ${cusip}`).fill("ACMR");
  await page.getByTestId("unresolved-cusip").first().getByRole("button", { name: "Pin" }).click();
  // The 13F name and the SEC name of ACMR differ: nothing is saved until the user confirms.
  await expect(page.getByTestId("pin-confirm")).toContainText("The names differ");
  await expect(page.getByTestId("unresolved-cusips")).toContainText(cusip);
  await page.getByTestId("pin-confirm").getByRole("button", { name: "Save anyway" }).click();
  await expect(msg(page)).toContainText(`Pinned ${cusip.slice(0, 6)} to ACMR`);
  await expect(page.getByTestId("unresolved-cusips")).not.toContainText(cusip);
});

test("an unresolved CUSIP can be dismissed, listed under Dismissed and restored", async ({ page }) => {
  await page.goto("/investors");
  const unresolved = page.getByTestId("unresolved-cusip");
  const before = await unresolved.count();
  expect(before).toBeGreaterThan(0);
  const cusip = (await unresolved.first().locator("span.font-mono").first().innerText()).trim();
  await unresolved.first().getByRole("button", { name: `Dismiss ${cusip.slice(0, 6)}` }).click();
  await expect(page).toHaveURL(/#unresolved$/);
  await expect(unresolved).toHaveCount(before - 1);
  await page.getByTestId("dismissed-toggle").getByRole("link").click();
  await expect(page.getByTestId("dismissed-cusip")).toHaveCount(1);
  await page.getByRole("button", { name: `Undo dismiss ${cusip.slice(0, 6)}` }).click();
  await expect(page.getByTestId("unresolved-cusip")).toHaveCount(before);
});

test("signals: the Source filter defaults to the watch list; Investors shows their buys", async ({ page }) => {
  await page.goto("/?days=365");
  await expect(page.getByLabel("Source")).toHaveValue("watchlist");
  await expect(page.getByTestId("signals-table")).not.toContainText("Investor buy");
  await page.getByLabel("Source").selectOption("investor");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/source=investor/);
  await expect(page.getByTestId("signals-table")).toContainText("Investor buy");
});

test("signals: the Superinvestor badge names the investor in its tooltip", async ({ page }) => {
  await page.goto("/?days=365");
  const badge = page.getByTestId("superinvestor-badge").first();
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute("title", /Sample Activist LP \(synthetic\): (13F \d{4}-\d{2}-\d{2}|13D)/);
});

test("ticker page: Big investors card, with the Excluded mark for an excluded pair", async ({ page }) => {
  await page.goto("/ticker/SMPLX");
  const card = page.getByTestId("big-investors");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Excluded");
});

test("rules page: investor alert settings save and a bad value is refused", async ({ page }) => {
  await page.goto("/rules");
  const form = page.getByTestId("investor-alerts-form");
  await form.getByLabel("Investor Form 4 minimum value").fill("lots");
  await form.getByRole("button", { name: "Save investor alerts" }).click();
  await expect(page.getByTestId("rules-msg")).toContainText("Not saved");
  await page.getByTestId("investor-alerts-form").getByLabel("13G mode").selectOption("push");
  await page.getByTestId("investor-alerts-form").getByRole("button", { name: "Save investor alerts" }).click();
  await expect(page.getByTestId("rules-msg")).toContainText("Investor alert settings saved");
  await expect(page.getByTestId("investor-alerts-form").getByLabel("13G mode")).toHaveValue("push");
  // Put the default back.
  await page.getByTestId("investor-alerts-form").getByLabel("13G mode").selectOption("digest");
  await page.getByTestId("investor-alerts-form").getByRole("button", { name: "Save investor alerts" }).click();
  await expect(page.getByTestId("investor-alerts-form").getByLabel("13G mode")).toHaveValue("digest");
});

test("status page: followed investors counts and filer polls", async ({ page }) => {
  await page.goto("/status");
  const s = page.getByTestId("investors-status");
  await expect(s.getByTestId("investors-followed")).toHaveText(/^\d+$/);
  await expect(s.getByTestId("investors-unresolved-exclusions")).toHaveText(/^\d+$/);
  await expect(s.getByTestId("filer-polls")).toBeVisible();
});

// ---- Quarter-over-quarter changes (B5b). The retire test is last: it closes the sample-activist flag for good (until the sample stack restarts).

test("investor page: the changes table, its chips and the period picker", async ({ page }) => {
  await page.goto("/investors/sample-activist");
  const card = page.getByTestId("f13-changes");
  await expect(card.getByRole("heading")).toContainText(/Changes in Q\d \d{4} vs Q\d \d{4}/);
  await expect(card.getByTestId("f13-not-final")).toBeVisible(); // the old filer's Q2 13F is missing, so the newest diff is provisional
  const all = await card.getByTestId("change-row").count();
  expect(all).toBeGreaterThan(3);

  await card.getByTestId("change-chip-added").click();
  await expect(page).toHaveURL(/kind=added/);
  const added = page.getByTestId("f13-changes").getByTestId("change-row");
  await expect(added.first()).toHaveAttribute("data-kind", "added");
  expect(await added.count()).toBeLessThan(all);
  await page.getByTestId("change-chip-all").click();
  await expect(page.getByTestId("f13-changes").getByTestId("change-row")).toHaveCount(all);

  // The picker: the older quarter is the one whose filer is missing; its status line says so.
  await page.getByTestId("period-picker").getByRole("link").nth(1).click();
  await expect(page).toHaveURL(/period=\d{4}-\d{2}-\d{2}/);
  await expect(page.getByTestId("f13-status-line")).toContainText("13F missing from Sample Activist Capital Inc");
  // The holdings below keep their own "As of" line.
  await expect(page.getByTestId("f13")).toContainText("As of");
});

test("sample-splits shows every note: split, reverse split with a new CUSIP, price-only split note, excluded issuer, value units", async ({ page }) => {
  await page.goto("/investors/sample-splits");
  await expect(page.getByTestId("f13-value-units")).toContainText("look reported in thousands");
  await page.getByTestId("period-picker").getByRole("link").nth(1).click(); // the quarter before: every other note
  const card = page.getByTestId("f13-changes");
  for (const text of ["split-adjusted 10-for-1", "split-adjusted 1-for-20", "CUSIP changed", "price suggests 1-for-5 split; check"]) await expect(card).toContainText(text);
  await expect(card.getByTestId("change-row").filter({ hasText: "VANTAGE PINE" })).toContainText("Excluded");
  await expect(card).toContainText("new position");
  await expect(card).toContainText("exited");
});

test("ticker page: the Big investors card says what the investor did in the latest quarter", async ({ page }) => {
  await page.goto("/ticker/BFLD");
  await expect(page.getByTestId("big-investor-change").first()).toHaveText(/^added [\d.]+[KM]? sh \(\+[\d.]+%\), Q\d \d{4}$/);
});

test("status page: the 13F wave panel", async ({ page }) => {
  await page.goto("/status");
  const panel = page.getByTestId("f13-wave");
  await expect(panel.getByTestId("f13-wave-head")).toContainText(/deadline \d{4}-\d{2}-\d{2}/);
  expect(await panel.getByTestId("f13-wave-row").count()).toBeGreaterThanOrEqual(2);
  await expect(panel.getByTestId("f13-summary-mode")).toHaveText(/^(off|digest|push)$/);
  await expect(panel.getByTestId("f13-open-flags")).toHaveText(/^\d+$/);
});

test("rules page: the 13F summary mode saves, and a bad value is refused", async ({ page }) => {
  await page.goto("/rules");
  const form = page.getByTestId("investor-alerts-form");
  await form.getByLabel("13F summary mode").selectOption("push");
  await form.getByRole("button", { name: "Save investor alerts" }).click();
  await expect(page.getByTestId("rules-msg")).toContainText("Investor alert settings saved");
  await expect(page.getByTestId("investor-alerts-form").getByLabel("13F summary mode")).toHaveValue("push");
  // A value the select does not offer (as a hand-made POST would send): refused, the saved one stays.
  await page.getByLabel("13F summary mode").evaluate((el) => {
    const s = el as HTMLSelectElement;
    s.add(new Option("loud", "loud"));
    s.value = "loud";
  });
  await page.getByTestId("investor-alerts-form").getByRole("button", { name: "Save investor alerts" }).click();
  await expect(page.getByTestId("rules-msg")).toContainText("Not saved");
  await expect(page.getByTestId("investor-alerts-form").getByLabel("13F summary mode")).toHaveValue("push");
  // Put the default back.
  await page.getByTestId("investor-alerts-form").getByLabel("13F summary mode").selectOption("digest");
  await page.getByTestId("investor-alerts-form").getByRole("button", { name: "Save investor alerts" }).click();
  await expect(page.getByTestId("investor-alerts-form").getByLabel("13F summary mode")).toHaveValue("digest");
});

test("Add filer only prefills the Edit form: nothing is saved until the user saves", async ({ page }) => {
  await page.goto("/investors?addfiler=sample-activist&line=0009999777%20Wholly%20Made%20Up%20Partners%20LP#investor-sample-activist");
  const admin = page.getByTestId("investor-admin").filter({ hasText: "Sample Activist LP (synthetic)" });
  await expect(admin.getByLabel("Filers of sample-activist")).toHaveValue(/0009999777 Wholly Made Up Partners LP$/);
  await page.goto("/investors");
  await expect(page.getByTestId("investor-admin").filter({ hasText: "Sample Activist LP (synthetic)" }).getByLabel("Filers of sample-activist")).not.toHaveValue(/0009999777/);
});

test("retiring the old filer closes its flag: Q2 complete, Q3 final", async ({ page }) => {
  await page.goto("/investors");
  const admin = page.getByTestId("investor-admin").filter({ hasText: "Sample Activist LP (synthetic)" });
  const flag = admin.getByTestId("f13-flag");
  await expect(flag).toHaveCount(1);
  await expect(flag).toContainText("13F missing from Sample Activist Capital Inc");
  await flag.getByRole("button", { name: /^Retired for 13F from \d{4}-\d{2}-\d{2}$/ }).click();
  await expect(msg(page)).toContainText("Retired 0009999011 for 13F from");
  await expect(page).toHaveURL(/#investor-sample-activist$/);
  await expect(page.getByTestId("investor-admin").filter({ hasText: "Sample Activist LP (synthetic)" }).getByTestId("f13-flag")).toHaveCount(0);

  await page.goto("/investors/sample-activist");
  await expect(page.getByTestId("f13-not-final")).toHaveCount(0); // Q3 is final now
  await page.getByTestId("period-picker").getByRole("link").nth(1).click();
  await expect(page.getByTestId("f13-status-line")).toContainText(/^Complete/); // Q2 is complete
});
