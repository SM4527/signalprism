import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One scripted answer; `body` objects are sent as JSON, strings as is. */
export interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Seen {
  url: string;
  authorization: string | undefined;
}

/** A local stand-in for api.tiingo.com: records every request and answers from a script, else 200 with `rows`. */
export class FakeTiingo {
  url = "";
  seen: Seen[] = [];
  /** Answers used first, one per request. */
  script: Answer[] = [];
  /** The default 200 body: rows in Tiingo's shape. */
  rows: unknown[] = [];
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      this.seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
      const a = this.script.shift() ?? { status: 200, body: this.rows };
      const body = typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {});
      res.writeHead(a.status, { "content-type": "application/json", ...a.headers }).end(body);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((ok) => this.server.close(() => ok()));
  }
}

/** A Tiingo daily row. `close` is the raw close; the adjusted fields are filled but SignalPrism ignores them. */
export const row = (date: string, close: number, splitFactor = 1, divCash = 0) => ({
  date: `${date}T00:00:00.000Z`,
  close,
  high: close,
  low: close,
  open: close,
  volume: 1000,
  adjClose: close,
  adjHigh: close,
  adjLow: close,
  adjOpen: close,
  adjVolume: 1000,
  divCash,
  splitFactor,
});
