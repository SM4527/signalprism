import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { COLUMNS_COOKIE } from "@/lib/columns";

it("the cookie name lives in a plain module, not in the client component (a server page would get a reference, not the string)", () => {
  expect(COLUMNS_COOKIE).toBe("sp_cols");
  expect(readFileSync("src/components/column-toggle.tsx", "utf8")).not.toMatch(/export const COLUMNS_COOKIE/);
});

it("accepts the returns columns r30 and r90 and ignores unknown names", async () => {
  const { parseColumns } = await import("@/lib/columns");
  expect(parseColumns("pe,r30,r90")).toEqual(["pe", "r30", "r90"]);
  expect(parseColumns("r30,bogus,,r120")).toEqual(["r30"]);
  expect(parseColumns(undefined)).toEqual([]);
});
