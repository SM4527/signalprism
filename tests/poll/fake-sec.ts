import { readFileSync, realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { SecClient } from "@/lib/sec/client";
import { RateLimiter } from "@/lib/sec/limiter";
import { FixtureFactsSource } from "@/lib/enrich/facts-source";
import { toRawCompanyFacts } from "../enrich/raw";

const FIXTURES = join(process.cwd(), "tests", "fixtures");

/** Decoded file name of a request path, or null if the path tries to climb or is malformed. */
export function fixtureName(path: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path.split("?")[0] ?? "");
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const parts = decoded.split("/");
  if (parts.some((p) => p === "..")) return null;
  const name = parts.pop();
  return name && name !== "." ? name : null;
}

/** Read `name` from `root`; undefined unless the resolved (and real) path stays inside `root`. */
export function readUnder(root: string, name: string): string | undefined {
  try {
    const base = realpathSync(resolve(root));
    const target = resolve(base, name);
    if (!target.startsWith(base + sep)) return undefined;
    const real = realpathSync(target);
    if (!real.startsWith(base + sep)) return undefined;
    return readFileSync(real, "utf8");
  } catch {
    return undefined;
  }
}

/** Answer `status` to the next `times` requests whose path contains `match`. */
export interface Rule {
  match: string;
  status: number;
  times: number;
  headers?: Record<string, string>;
}

export const NOW_ISO = "2026-11-26T15:00:00Z";

export const TICKERS = {
  "0": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics" },
  "1": { cik_str: 9000006, ticker: "FLCN", title: "Falcon Foods" },
  "2": { cik_str: 9000011, ticker: "MLFM", title: "Malformed Co" },
};

/** The same companies in the shape of `company_tickers_exchange.json`. */
export const TICKERS_EXCHANGE = {
  fields: ["cik", "name", "ticker", "exchange"],
  data: [
    [9000001, "Acme Robotics", "ACMR", "Nasdaq"],
    [9000006, "Falcon Foods", "FLCN", "NYSE"],
    [9000011, "Malformed Co", "MLFM", "OTC"],
  ],
};

/** A local stand-in for data.sec.gov and www.sec.gov, backed by the submissions and Form 4 fixtures. */
export class FakeSec {
  requests: { path: string; userAgent: string | undefined }[] = [];
  rules: Rule[] = [];
  /** Replaces the body served at an exact path. */
  bodies = new Map<string, string>();
  url = "";
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      const path = req.url ?? "";
      this.requests.push({ path, userAgent: req.headers["user-agent"] });
      const rule = this.rules.find((r) => r.times > 0 && path.includes(r.match));
      if (rule) {
        rule.times--;
        res.writeHead(rule.status, rule.headers).end();
        return;
      }
      const body = this.bodies.get(path) ?? this.fixture(path);
      if (body === undefined) res.writeHead(404).end();
      else res.writeHead(200).end(body);
    });
  }

  private facts = new FixtureFactsSource();

  /** companyfacts for a fixture company, served in SEC's raw shape; undefined for an unknown CIK. */
  private companyFacts(path: string): string | undefined {
    const m = /^\/api\/xbrl\/companyfacts\/CIK(\d{10})\.json$/.exec(path);
    if (!m) return undefined;
    const f = this.facts.lookup(m[1]);
    return f ? toRawCompanyFacts(f) : undefined;
  }

  private fixture(path: string): string | undefined {
    if (path.startsWith("/api/xbrl/")) return this.companyFacts(path);
    if (path === "/files/company_tickers.json") return JSON.stringify(TICKERS);
    if (path === "/files/company_tickers_exchange.json") return JSON.stringify(TICKERS_EXCHANGE);
    const name = fixtureName(path);
    if (name === null) return undefined;
    if (path.startsWith("/submissions/")) return readUnder(join(FIXTURES, "submissions"), name);
    if (path.startsWith("/Archives/")) {
      // Archives hold Form 4 XML and, since M10, Schedule 13D/13G documents.
      return (
        readUnder(join(FIXTURES, "form4"), name) ?? readUnder(join(FIXTURES, "sched13"), name)
      );
    }
    return undefined;
  }

  async start(): Promise<void> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((ok) => this.server.close(() => ok()));
  }

  get urls() {
    return { dataUrl: this.url, archivesUrl: this.url };
  }

  /** Requests whose path contains `part`, in arrival order. */
  paths(part = ""): string[] {
    return this.requests.map((r) => r.path).filter((p) => p.includes(part));
  }
}

/** A client on a fake clock: waits advance time instantly and are recorded. */
export function testClient(userAgent = "SignalPrismTest test@example.invalid") {
  const clock = { t: Date.parse(NOW_ISO) };
  const waits: number[] = [];
  const now = () => clock.t;
  const wait = async (ms: number) => {
    waits.push(ms);
    clock.t += ms;
  };
  const client = new SecClient({ userAgent, now, wait, limiter: new RateLimiter(8, now, wait) });
  return { client, clock, waits };
}
