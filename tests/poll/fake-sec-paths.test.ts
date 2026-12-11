import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeSec, fixtureName, readUnder } from "./fake-sec";

/** Raw request: node's http client sends the path untouched, unlike fetch's URL normalisation. */
function get(base: string, path: string): Promise<number> {
  const u = new URL(base);
  return new Promise((ok, fail) => {
    const r = request({ host: u.hostname, port: u.port, path }, (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    r.on("error", fail);
    r.end();
  });
}

describe("fake SEC path guard", () => {
  const sec = new FakeSec();
  beforeAll(() => sec.start());
  afterAll(() => sec.stop());

  it.each([
    "/submissions/../../package.json",
    "/submissions/..%2f..%2fpackage.json",
    "/submissions/%2e%2e%2f%2e%2e%2fpackage.json",
    "/Archives/edgar/data/1/%2e%2e%2f",
    "/Archives/../../../etc/passwd",
    "/Archives/%2e%2e/%2e%2e/etc/passwd",
    "/Archives/edgar/data/1/..%2f..%2f..%2fpackage.json",
    "/Archives/%2Fetc%2Fpasswd",
    "/submissions/%00",
    "/submissions/%zz",
    "/submissions/..\\..\\package.json",
    "/../",
    "/%2e%2e%2f",
  ])("404 for %s", async (p) => {
    expect(await get(sec.url, p)).toBe(404);
  });

  it("rejects escapes at the helpers", () => {
    expect(fixtureName("/a/%2e%2e%2f")).toBeNull();
    expect(fixtureName("/a/b.xml")).toBe("b.xml");
    expect(readUnder(process.cwd() + "/tests/fixtures/form4", "../../../package.json")).toBeUndefined();
    expect(readUnder(process.cwd() + "/tests/fixtures/form4", "/etc/passwd")).toBeUndefined();
  });
});
