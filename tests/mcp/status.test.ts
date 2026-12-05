import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/mcp/status/route";
import { StatusResponse } from "@/lib/mcp/schemas";
import { formatEt } from "@/lib/format";
import { seedSamplePollRuns } from "@/lib/seed-sample";
import { setExposureStatus } from "@/lib/watchlist/exposure";
import { stubConfigEnv } from "../env";
import { req, seedRouteDb } from "./helpers";

let db: ReturnType<typeof seedRouteDb>;
beforeAll(() => void (db = seedRouteDb()));

describe("GET /api/mcp/status", () => {
  it("reports the sample stack, the watch list size and as_of", async () => {
    const r = await GET(req("/api/mcp/status"));
    expect(r.status).toBe(200);
    const s = StatusResponse.parse(await r.json());
    expect(s.stack).toBe("sample");
    expect(s.companies_watched).toBeGreaterThan(0);
    expect(s.last_poll).not.toBeNull();
    expect(s.paused_until).toBeNull();
    expect(s.as_of).toMatch(/ ET$/);
  });

  it("folioprismExposure is not_configured, unavailable or available", async () => {
    const status = async () => StatusResponse.parse(await (await GET(req("/api/mcp/status"))).json());
    expect((await status()).folioprismExposure).toBe("not_configured");
    stubConfigEnv({ DB_PATH: ":memory:", FOLIOPRISM_URL: "http://127.0.0.1:9" });
    setExposureStatus(undefined);
    expect((await status()).folioprismExposure).toBe("unavailable");
    setExposureStatus("unavailable");
    expect((await status()).folioprismExposure).toBe("unavailable");
    setExposureStatus("available");
    expect((await status()).folioprismExposure).toBe("available");
    setExposureStatus(undefined);
    stubConfigEnv({ DB_PATH: ":memory:" });
  });

  it("rejects any query parameter with 400", async () => {
    expect((await GET(req("/api/mcp/status?x=1"))).status).toBe(400);
  });

  describe("last_success_at", () => {
    const T = (h: number) => `2026-11-20T${String(h).padStart(2, "0")}:00:00.000Z`;
    const run = (h: number, requests: number, errors: number) =>
      db
        .prepare("INSERT INTO poll_run (started_at, finished_at, requests, errors) VALUES (?, ?, ?, ?)")
        .run(T(h - 1), T(h), requests, errors);
    const status = async () => StatusResponse.parse(await (await GET(req("/api/mcp/status"))).json());
    const clear = () => db.prepare("DELETE FROM poll_run").run();

    afterAll(() => seedSamplePollRuns(db, new Date()));

    it("is null with no runs", async () => {
      clear();
      const s = await status();
      expect(s.last_poll).toBeNull();
      expect(s.last_success_at).toBeNull();
    });

    it("is the finished_at of a healthy run", async () => {
      clear();
      run(10, 20, 0);
      expect((await status()).last_success_at).toBe(formatEt(T(10)));
    });

    it("counts a partial failure (1 error in 20 requests)", async () => {
      clear();
      run(10, 20, 0);
      run(11, 20, 1);
      expect((await status()).last_success_at).toBe(formatEt(T(11)));
    });

    it.each([
      ["all requests failed", 3, 3],
      ["a pause row", 0, 1],
    ])("falls back to the earlier clean run when the latest is %s", async (_n, requests, errors) => {
      clear();
      run(10, 20, 0);
      run(12, requests, errors);
      const s = await status();
      expect(s.last_success_at).toBe(formatEt(T(10)));
      expect(s.last_poll?.finished_at).toBe(formatEt(T(12)));
    });

    it("ignores an unfinished run and counts an empty clean run", async () => {
      clear();
      db.prepare("INSERT INTO poll_run (started_at) VALUES (?)").run(T(9));
      expect((await status()).last_success_at).toBeNull();
      run(10, 0, 0);
      expect((await status()).last_success_at).toBe(formatEt(T(10)));
    });
  });
});
