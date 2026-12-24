import fs from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { THEME_KEY, THEME_SCRIPT, isDark, nextTheme, parseTheme, readTheme, writeTheme } from "@/lib/theme";

afterEach(() => vi.unstubAllGlobals());

const throwing = () => {
  throw new Error("blocked");
};

describe("theme choice", () => {
  test.each([
    ["light", "light"],
    ["dark", "dark"],
    ["system", "system"],
    [null, "light"],
    ["", "light"],
    ["DARK", "light"],
    ["toString", "light"],
  ])("parseTheme(%s) is %s", (raw, expected) => expect(parseTheme(raw)).toBe(expected));

  test("only System follows the OS", () => {
    expect([isDark("light", true), isDark("dark", false), isDark("system", true), isDark("system", false)]).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  test("cycles light, dark, system", () => {
    expect([nextTheme("light"), nextTheme("dark"), nextTheme("system")]).toEqual(["dark", "system", "light"]);
  });

  test("blocked storage reads as light and never throws on write", () => {
    vi.stubGlobal("localStorage", { getItem: throwing, setItem: throwing });
    expect(readTheme()).toBe("light");
    expect(() => writeTheme("dark")).not.toThrow();
  });
});

describe("script in <head>", () => {
  function run(getItem: (key: string) => string | null, systemDark: boolean) {
    const add = vi.fn();
    new Function("localStorage", "matchMedia", "document", THEME_SCRIPT)(
      { getItem },
      () => ({ matches: systemDark }),
      { documentElement: { classList: { add } } },
    );
    return add.mock.calls.length === 1 && add.mock.calls[0][0] === "dark";
  }

  test("agrees with parseTheme and isDark for every value", () => {
    for (const raw of ["light", "dark", "system", null, "", "DARK"]) {
      for (const system of [true, false]) {
        expect(run((key) => (key === THEME_KEY ? raw : null), system)).toBe(isDark(parseTheme(raw), system));
      }
    }
  });

  test("blocked storage stays light", () => expect(run(throwing, true)).toBe(false));
});

test("every light theme token has a dark value", () => {
  const css = fs.readFileSync("src/app/globals.css", "utf8");
  const tokens = (selector: string) => {
    const block = css.split(`\n${selector} {`)[1].split("}")[0];
    return [...block.matchAll(/^\s+(--[\w-]+):/gm)].map((m) => m[1]);
  };
  const dark = tokens(".dark");
  const light = tokens(":root").filter((t) => t !== "--radius");
  expect(light.length).toBeGreaterThan(20);
  expect(light.filter((t) => !dark.includes(t))).toEqual([]);
});
