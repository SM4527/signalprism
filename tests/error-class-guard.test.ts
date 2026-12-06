import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|mjs|js|sh)$/.test(n) ? [p] : [];
  });

it("no code reads constructor.name: a production build renames classes, so stored and printed error classes use error.name", () => {
  const hits = [...files("src"), ...files("scripts")].flatMap((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .map((line, i) => ({ f, i: i + 1, line }))
      .filter(({ line }) => /constructor\.name/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line) && !/\/\/.*constructor\.name/.test(line)),
  );
  expect(hits.map((h) => `${h.f}:${h.i}`)).toEqual([]);
});
