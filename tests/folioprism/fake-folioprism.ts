import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const DIR = join(process.cwd(), "tests", "fixtures", "folioprism");
export const fixture = (name: "holdings" | "analysis" | "exposure" | "exposure-sample") => JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));

export interface FakeFolio {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

/** Serves the captured sample fixtures (or overrides) on a random local port and records "METHOD path". */
export async function startFakeFolio(
  override: Partial<Record<"/api/holdings" | "/api/analysis", unknown>> = {},
  status = 200,
  /** `/api/exposure`: a number answers that status with no body (404 = FolioPrism before 1.5.0); a function builds the body from the asked tickers; default echoes the fixture rows asked for, others held:false at 0. */
  exposure: number | ((asked: string[]) => unknown) = (asked) => exposureBody(asked),
): Promise<FakeFolio> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url?.startsWith("/api/exposure")) {
      const asked = (new URL(req.url, "http://x").searchParams.get("ticker") ?? "").split(",").filter(Boolean);
      const body = typeof exposure === "number" ? null : exposure(asked);
      res.writeHead(typeof exposure === "number" ? exposure : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    const body =
      override[req.url as "/api/holdings"] ??
      (req.url === "/api/holdings" ? fixture("holdings") : req.url === "/api/analysis" ? fixture("analysis") : null);
    res.writeHead(body === null ? 404 : status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** Fixture rows for the asked tickers (matched after normalizing BRK-B and BRK.B alike); others are not held. */
export function exposureBody(asked: string[]) {
  const norm = (t: string) => t.toUpperCase().replaceAll("-", ".");
  const rows = fixture("exposure").results as { ticker: string }[];
  return {
    ...fixture("exposure"),
    results: asked.map((t) => rows.find((r) => norm(r.ticker) === norm(t)) ?? { ticker: norm(t), held: false, totalPct: "0.0000", directPct: "0.0000", viaFunds: [], inTop50: false, rank: null, mergedWith: [] }),
  };
}
