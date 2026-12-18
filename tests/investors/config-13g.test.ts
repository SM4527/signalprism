import { expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { loadNotificationConfig } from "@/lib/queries/rules";
import { FormError } from "@/lib/form-action";
import { saveInvestorAlerts } from "@/lib/notify/settings";
import { seedDefaults } from "@/lib/signals/rules";

it("INVESTOR_13G_MODE defaults to digest, accepts off/digest/push and rejects anything else", () => {
  expect(loadConfig({}).INVESTOR_13G_MODE).toBe("digest");
  for (const m of ["off", "digest", "push"]) expect(loadConfig({ INVESTOR_13G_MODE: m }).INVESTOR_13G_MODE).toBe(m);
  expect(() => loadConfig({ INVESTOR_13G_MODE: "loud" })).toThrow();
});

it("seeds the stored setting on first start only, like the Form 4 threshold; the 13D/A threshold defaults to 1.0 pp", () => {
  const db = openDb(":memory:");
  seedDefaults(db, "off", "1000000", "push");
  expect(loadNotificationConfig(db)).toMatchObject({ investor13gMode: "push", investor13daMinPp: "1.0" });
  seedDefaults(db, "off", "1000000", "off");
  expect(loadNotificationConfig(db)!.investor13gMode).toBe("push"); // a later start does not overwrite it
});

it("INVESTOR_13F_SUMMARY_MODE defaults to digest, accepts off/digest/push, seeds the stored setting once", () => {
  expect(loadConfig({}).INVESTOR_13F_SUMMARY_MODE).toBe("digest");
  for (const m of ["off", "digest", "push"]) expect(loadConfig({ INVESTOR_13F_SUMMARY_MODE: m }).INVESTOR_13F_SUMMARY_MODE).toBe(m);
  expect(() => loadConfig({ INVESTOR_13F_SUMMARY_MODE: "loud" })).toThrow();
  const db = openDb(":memory:");
  seedDefaults(db, "off", "1000000", "digest", "push");
  expect(loadNotificationConfig(db)!.investor13fSummaryMode).toBe("push");
  seedDefaults(db, "off", "1000000", "digest", "off");
  expect(loadNotificationConfig(db)!.investor13fSummaryMode).toBe("push");
});

it("the Rules form saves the 13F summary mode with the other investor alerts, and a bad value saves nothing", () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  const form = (mode: string) => {
    const f = new FormData();
    f.set("investorF4MinValue", "2000000");
    f.set("investor13daMinPp", "1.5");
    f.set("investor13gMode", "push");
    f.set("investor13fSummaryMode", mode);
    return f;
  };
  expect(saveInvestorAlerts(db, form("push"))).toBe("Investor alert settings saved.");
  expect(loadNotificationConfig(db)).toMatchObject({ investor13fSummaryMode: "push", investor13gMode: "push", investorF4MinValue: "2000000" });
  expect(() => saveInvestorAlerts(db, form("loud"))).toThrow(FormError);
  expect(() => saveInvestorAlerts(db, form(""))).toThrow(FormError);
  expect(loadNotificationConfig(db)!.investor13fSummaryMode).toBe("push");
  saveInvestorAlerts(db, form("off"));
  expect(loadNotificationConfig(db)!.investor13fSummaryMode).toBe("off");
});
