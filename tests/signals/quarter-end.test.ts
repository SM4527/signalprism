import { describe, expect, it } from "vitest";
import { quarterEndFor } from "@/lib/seed-sample";

describe("the sample 13F period is a quarter end", () => {
  it("is the newest quarter end at least 45 days back, then one quarter per ~91 days", () => {
    expect(quarterEndFor("2026-12-12", 90)).toBe("2026-09-30");
    expect(quarterEndFor("2026-12-12", 181)).toBe("2026-06-30");
    expect(quarterEndFor("2026-12-12", 270)).toBe("2026-03-31");
    expect(quarterEndFor("2027-01-10", 90)).toBe("2026-09-30"); // Dec 31 is not 45 days back yet
    expect(quarterEndFor("2027-02-14", 90)).toBe("2026-12-31");
    expect(quarterEndFor("2027-02-13", 90)).toBe("2026-09-30");
    expect(quarterEndFor("2027-02-14", 270)).toBe("2026-06-30");
    expect(quarterEndFor("2026-11-14", 90)).toBe("2026-09-30");
  });
});
