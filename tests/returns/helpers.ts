import Database from "better-sqlite3";
import { migrate } from "@/lib/db";
import { PriceProviderError, type PriceProvider, type RawBar } from "@/lib/enrich/price-provider";
import { isBusinessDay } from "@/lib/sec/lag";
import { addDays } from "@/lib/signals/dates";

/** Business-day raw bars from `from` to `to`; `close(date)` gives each close. */
export function series(from: string, to: string, close: (d: string) => string = () => "100", skip: string[] = []): RawBar[] {
  const out: RawBar[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isBusinessDay(d) && !skip.includes(d)) out.push({ date: d, close: close(d), splitFactor: "1" });
  return out;
}

/** A provider over in-memory series that records every request and can fail per ticker. */
export class ScriptedProvider implements PriceProvider {
  name = "fake";
  calls: string[] = [];
  fail = new Map<string, PriceProviderError>();
  data: Record<string, RawBar[]>;
  constructor(data: Record<string, RawBar[]>) {
    this.data = data;
  }

  async dailyCloses(ticker: string, from: string, to: string): Promise<RawBar[]> {
    this.calls.push(ticker);
    const err = this.fail.get(ticker);
    if (err) throw err;
    const bars = this.data[ticker];
    if (!bars) throw new PriceProviderError("not_found", "no series");
    return bars.filter((b) => b.date >= from && b.date <= to);
  }
}

export function makeDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  return db;
}

let seq = 0;
export interface TestSignal {
  id: number;
  cik?: string;
  ticker?: string | null;
  filedAt: string;
  filingId?: number;
  amendsId?: number | null;
  formType?: string;
  supersededByFiling?: number | null;
  roundTrip?: number;
  planKind?: string | null;
}

/** A filing and one signal on it. Filing id defaults to the signal id. */
export function addSignal(db: Database.Database, s: TestSignal): void {
  const filingId = s.filingId ?? s.id;
  const cik = s.cik ?? `000900${String(1000 + s.id)}`;
  const ticker = s.ticker === undefined ? "ACMR" : s.ticker;
  seq++;
  db.prepare("INSERT OR IGNORE INTO filing (id, accession_no, form_type, issuer_cik, ticker, filed_at, amends_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(filingId, `T-${seq}`, s.formType ?? "4", cik, ticker, s.filedAt, s.amendsId ?? null);
  db.prepare(
    "INSERT INTO signal (id, filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days, superseded_by_filing_id, round_trip, plan_kind) VALUES (?, ?, 1, ?, ?, '1', '1', '1', 0, ?, ?, ?)",
  ).run(s.id, filingId, cik, s.filedAt, s.supersededByFiling ?? null, s.roundTrip ?? 0, s.planKind ?? null);
}

export type RowDump = { signal_id: number; horizon_days: number; status: string; reason: string | null; ret_pct: string | null; base_date: string | null; error: string | null };
export const dump = (db: Database.Database): RowDump[] =>
  db.prepare("SELECT signal_id, horizon_days, status, reason, ret_pct, base_date, error FROM signal_return ORDER BY signal_id, horizon_days").all() as RowDump[];
