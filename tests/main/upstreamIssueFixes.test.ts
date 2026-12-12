import { describe, expect, it } from "vitest";

import { extractAverageFromStatsPayload } from "../../config/shared/wfmStats";
import {
  bestAuthz,
  createAuthzScanDiagnostics,
  scanBufferForAuthz,
} from "../../services/gameMemoryAuthz";

describe("upstream issue regression fixes", () => {
  it("falls back to login response JSON id and Nonce when URL auth strings are absent", () => {
    const buf = Buffer.from(
      'noise {"id":"507f1f77bcf86cd799439011","DisplayName":"Tenno","Nonce":987654321} tail',
      "utf8",
    );
    const counts = new Map<string, number>();
    const jsonCounts = new Map<string, number>();
    const diag = createAuthzScanDiagnostics();

    scanBufferForAuthz(buf, counts, diag, jsonCounts);
    expect(counts.size).toBe(0);
    expect(bestAuthz(jsonCounts).authz).toBe("?accountId=507f1f77bcf86cd799439011&nonce=987654321");
  });

  it("rejects short nonces under 5 digits in login JSON fallback", () => {
    const buf = Buffer.from('{"id":"507f1f77bcf86cd799439011","Nonce":1234}', "utf8");
    const counts = new Map<string, number>();
    const jsonCounts = new Map<string, number>();
    scanBufferForAuthz(buf, counts, undefined, jsonCounts);
    expect(jsonCounts.size).toBe(0);
  });

  it("rejects extreme 48h closed-price spikes even without a sell-book or 90d reference", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const payload = {
      payload: {
        statistics_live: { "48hours": [] },
        statistics_closed: {
          "48hours": [
            { datetime: "2026-12-10T10:00:00.000Z", wa_price: 10, volume: 3 },
            { datetime: "2026-12-10T11:00:00.000Z", wa_price: 12, volume: 2 },
            { datetime: "2026-12-10T11:30:00.000Z", wa_price: 500, volume: 1 },
          ],
          "90days": [],
        },
      },
    };

    const result = extractAverageFromStatsPayload(payload, { now });
    expect(result).not.toBeNull();
    expect(result?.average).toBe(11);
    expect(result?.volume).toBe(5);
  });
});
