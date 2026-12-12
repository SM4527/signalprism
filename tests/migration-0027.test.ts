import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { openDb } from "@/lib/db";

it("0027 adds transaction_line.convertible_buy (default 0) and signal.security_class (null) without touching rows", () => {
  const db = openDb(":memory:");
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string; dflt_value: string | null; notnull: number }[]);
  expect(readdirSync("migrations").some((f) => f.startsWith("0027"))).toBe(true);
  expect(cols("transaction_line").find((c) => c.name === "convertible_buy")).toMatchObject({ dflt_value: "0", notnull: 1 });
  expect(cols("signal").find((c) => c.name === "security_class")).toMatchObject({ notnull: 0 });
  expect(readFileSync("migrations/0027_table2_class_purchases.sql", "utf8")).not.toMatch(/UPDATE|INSERT|DELETE/i);
});
