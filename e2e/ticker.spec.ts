import { expect, test } from "@playwright/test";

test("ticker page groups a month's ESPP buys and tags an ADS buy", async ({ page }) => {
  await page.goto("/ticker/QZM");
  await expect(page.getByRole("heading", { name: "QZM", exact: true })).toBeVisible();
  await expect(page.getByTestId("also-ticker")).toHaveText("also QZMWF");
  await expect(page.getByTestId("espp-group")).toHaveCount(2);

  const group = page.getByTestId("espp-group").first();
  await expect(group.getByTestId("ticker-signal").first()).toBeHidden();
  await group.locator("summary").click();
  await expect(group.getByTestId("ticker-signal").first()).toBeVisible();

  await expect(page.getByTestId("ads-tag")).toHaveText("ADS");
});
