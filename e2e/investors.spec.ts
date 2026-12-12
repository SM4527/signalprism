import { expect, test } from "@playwright/test";

const msg = (page: import("@playwright/test").Page) => page.getByTestId("investors-msg");

test("investors tab lists the sample investors with filers, 13F period and open stakes", async ({ page }) => {
  await page.goto("/investors");
  await expect(page.getByText("SAMPLE DATA")).toBeVisible();
  const rows = page.getByTestId("investor-row");
  await expect(rows).toHaveCount(5);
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
  // The sample 13F has two CUSIPs no company matches (an ambiguous name and an unlisted one).
  const unresolved = page.getByTestId("unresolved-cusip");
  await expect(unresolved).toHaveCount(2);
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
