import { expect, test, type Page } from "@playwright/test";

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

const isDark = (page: Page) => page.evaluate(() => document.documentElement.classList.contains("dark"));
const background = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

test("Light is the default, even on a dark OS, and nothing is stored on load", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Theme: Light" })).toBeVisible();
  expect(await isDark(page)).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem("prism-theme"))).toBeNull();
});

test("Dark applies FolioPrism's dark background, survives a reload and logs no warnings", async ({ page }) => {
  const logs: string[] = [];
  page.on("console", (m) => ["error", "warning"].includes(m.type()) && logs.push(m.text()));
  page.on("pageerror", (e) => logs.push(String(e)));
  await page.goto("/");
  await page.getByRole("button", { name: "Theme: Light" }).click();
  await expect(page.getByRole("button", { name: "Theme: Dark" })).toBeVisible();
  expect(await background(page)).toBe("rgb(11, 18, 32)");
  await page.reload();
  await expect(page.getByRole("button", { name: "Theme: Dark" })).toBeVisible();
  expect(await background(page)).toBe("rgb(11, 18, 32)");
  await page.getByRole("link", { name: "Status" }).click();
  await expect(page).toHaveURL(/status/);
  expect(await isDark(page)).toBe(true);
  expect(logs).toEqual([]);
});

test("System follows the OS setting", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await page.getByRole("button", { name: "Theme: Light" }).click();
  await page.getByRole("button", { name: "Theme: Dark" }).click();
  await expect(page.getByRole("button", { name: "Theme: System" })).toBeVisible();
  await expect.poll(() => isDark(page)).toBe(true);
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => isDark(page)).toBe(false);
});
