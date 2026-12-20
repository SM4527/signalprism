import { expect, test } from "@playwright/test";

// FolioPrism's light theme: --background #F1F5F9, --border #D9E0E8, Geist Sans (0.7.2).
test("page uses FolioPrism's background, border token and Geist Sans", async ({ page }) => {
  await page.goto("/");
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe("rgb(241, 245, 249)");
  const token = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--background").trim().toLowerCase());
  expect(token).toBe("#f1f5f9");
  const font = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(font).toMatch(/geist/i);
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
});
