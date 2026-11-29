import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/mcp/status/route";
import { StatusResponse } from "@/lib/mcp/schemas";
import { seedSamplePollRuns } from "@/lib/seed-sample";
import { req, seedRouteDb } from "./helpers";

type Row = { started_at: string; finished_at: string; requests: number; errors: number };
const rows = (db: ReturnType<typeof seedRouteDb>) =>
  db.prepare("SELECT started_at, finished_at, requests, errors FROM poll_run ORDER BY id").all() as Row[];

describe("sample poll runs", () => {
  it("a fresh sample DB has a non-null last_success_at", async () => {
    seedRouteDb();
    const s = StatusResponse.parse(await (await GET(req("/api/mcp/status"))).json());
    expect(s.last_success_at).not.toBeNull();
    expect(s.last_success_at).toBe(s.last_poll?.finished_at);
  });

  it("a second startup still has exactly two rows, with refreshed times", () => {
    const db = seedRouteDb();
    const first = rows(db);
    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({ requests: 20, errors: 1 });
    expect(first[1]).toMatchObject({ errors: 0 });

    const later = new Date(Date.now() + 3 * 3_600_000);
    seedSamplePollRuns(db, later);
    const second = rows(db);
    expect(second).toHaveLength(2);
    expect(Date.parse(second[1].finished_at)).toBe(later.getTime() - 20 * 60_000);
    expect(Date.parse(second[0].finished_at)).toBe(later.getTime() - 120 * 60_000);
    expect(second[1].finished_at > first[1].finished_at).toBe(true);
  });
});
