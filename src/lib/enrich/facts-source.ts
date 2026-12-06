import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SecClient } from "../sec/client.ts";
import { fetchCompanyFacts } from "../sec/companyfacts.ts";
import type { TrimmedFacts } from "../sec/companyfacts-schema.ts";
import { parseTrimmedFacts } from "./fundamentals.ts";

/** Where trimmed companyfacts come from: SEC in live mode, fixtures in mock mode. */
export interface FactsSource {
  readonly name: string;
  get(cik: string): Promise<TrimmedFacts>;
}

export class SecFactsSource implements FactsSource {
  readonly name = "sec";
  private client: SecClient;
  private dataUrl: string;

  constructor(client: SecClient, dataUrl: string) {
    this.client = client;
    this.dataUrl = dataUrl;
  }

  get(cik: string): Promise<TrimmedFacts> {
    return fetchCompanyFacts(this.client, this.dataUrl, cik);
  }
}

export class NoFactsError extends Error {
  constructor(cik: string) {
    super(`no companyfacts fixture for ${cik}`);
    this.name = "NoFactsError";
  }
}

export const DEFAULT_FACTS_FIXTURES = join(process.cwd(), "tests", "fixtures", "companyfacts");

/** Trimmed fixtures keyed by the `cik` inside each file (the folder and its `sample/` subfolder). Never touches the network. */
export class FixtureFactsSource implements FactsSource {
  readonly name = "fixtures";
  private byCik = new Map<string, TrimmedFacts>();

  constructor(dir = DEFAULT_FACTS_FIXTURES) {
    for (const d of [dir, join(dir, "sample")]) {
      let files: string[] = [];
      try {
        files = readdirSync(d).filter((f) => f.endsWith(".json"));
      } catch {
        continue;
      }
      for (const f of files) {
        const facts = parseTrimmedFacts(JSON.parse(readFileSync(join(d, f), "utf8")));
        this.byCik.set(facts.cik, facts);
      }
    }
  }

  /** The fixture for a CIK, or undefined. */
  lookup(cik: string): TrimmedFacts | undefined {
    return this.byCik.get(cik.padStart(10, "0"));
  }

  async get(cik: string): Promise<TrimmedFacts> {
    const facts = this.lookup(cik);
    if (!facts) throw new NoFactsError(cik);
    return facts;
  }
}
