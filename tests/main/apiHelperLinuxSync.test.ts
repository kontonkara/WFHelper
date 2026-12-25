import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MemoryScanVisitor, ProcessMemoryReader } from "../../services/gameMemoryAuthz";

const h = vi.hoisted(() => ({
  userData: "",
  processKey: "linux:1001:55555" as string | null,
  readGameAuthz: vi.fn(),
  httpsResponses: [] as Array<{ statusCode: number; body: string }>,
  httpsCalls: [] as string[],
  noteAuthz: vi.fn(),
  noteInventorySnapshot: vi.fn(),
  rebindInventorySnapshotIfSameAccount: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getPath: () => h.userData, isPackaged: false },
}));
vi.mock("../../services/logger", () => ({
  withScope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../services/gameMemoryAuthz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/gameMemoryAuthz")>();
  return {
    ...actual,
    getWarframeProcessKeyLinux: () => h.processKey,
    readGameAuthz: (...args: unknown[]) => h.readGameAuthz(...args),
  };
});
vi.mock("../../services/warframeStatus", () => ({
  getWarframeProcessState: () => true,
  isWarframeRunningCached: () => true,
}));
vi.mock("../../services/eeLogPath", () => ({
  resolveEeLogPath: () => null,
}));
vi.mock("../../services/codexProfile", () => ({
  noteAuthz: (...args: unknown[]) => h.noteAuthz(...args),
  noteInventorySnapshot: (...args: unknown[]) => h.noteInventorySnapshot(...args),
  rebindInventorySnapshotIfSameAccount: (...args: unknown[]) =>
    h.rebindInventorySnapshotIfSameAccount(...args),
}));
vi.mock("node:https", () => ({
  default: {
    get: (
      url: string,
      _opts: unknown,
      cb: (res: EventEmitter & { statusCode: number; headers: Record<string, string> }) => void,
    ) => {
      h.httpsCalls.push(url);
      const next = h.httpsResponses.shift() ?? { statusCode: 500, body: "" };
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      });
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: next.statusCode,
          headers: {},
          destroy: vi.fn(),
        });
        cb(res);
        if (next.body.length > 0) res.emit("data", Buffer.from(next.body, "utf8"));
        res.emit("end");
      });
      return req;
    },
  },
}));

type Runner = typeof import("../../services/apiHelperRunner");

const realPlatform = process.platform;
const ACC = "0123456789abcdef01234567";
const AUTHZ_1 = `?accountId=${ACC}&nonce=11111111`;
const AUTHZ_2 = `?accountId=${ACC}&nonce=22222222`;
h.userData = fs.mkdtempSync(path.join(os.tmpdir(), "wfh-linux-sync-"));
let runner: Runner;

function syncOid(epochMs: number): string {
  return (
    Math.floor(epochMs / 1000)
      .toString(16)
      .padStart(8, "0") + "a".repeat(16)
  );
}

function makeInventoryJson(epochMs: number, marker: string, created = "1700000000000"): string {
  return JSON.stringify({
    Suits: [],
    Created: { $date: { $numberLong: created } },
    LastInventorySync: { $oid: syncOid(epochMs) },
    Marker: marker,
  });
}

function helperInventoryPath(): string {
  return path.join(h.userData, "api-helper", "inventory.json");
}

async function feedMemoryCopy(visitor: MemoryScanVisitor | undefined, json: string): Promise<void> {
  if (!visitor) return;
  const buf = Buffer.from(json, "utf8");
  const base = 0x10000;
  const region = { start: base, end: base + buf.length };
  visitor.chunk(buf, base, region);
  const reader: ProcessMemoryReader = {
    read: async (address, out) => buf.copy(out, 0, address - base),
  };
  await visitor.finish?.(reader);
}

beforeEach(async () => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  vi.resetModules();
  vi.clearAllMocks();
  fs.rmSync(path.join(h.userData, "api-helper"), { recursive: true, force: true });
  h.processKey = "linux:1001:55555";
  h.httpsResponses = [];
  h.httpsCalls = [];
  h.readGameAuthz.mockReset();
  runner = await import("../../services/apiHelperRunner");
});

afterEach(() => {
  runner.stopPolling();
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
});

afterAll(() => {
  fs.rmSync(h.userData, { recursive: true, force: true });
});

describe("Linux apiHelperRunner auth caching and memory fallback", () => {
  it("reuses cached session auth across polls for the same process without rescanning memory", async () => {
    const t1 = Date.UTC(2026, 11, 24, 18, 0, 0);
    const t2 = Date.UTC(2026, 11, 24, 18, 10, 0);
    h.readGameAuthz.mockResolvedValue({
      authz: AUTHZ_1,
      reason: "ok-1x",
      processKey: "linux:1001:55555",
    });
    h.httpsResponses.push(
      { statusCode: 200, body: makeInventoryJson(t1, "first") },
      { statusCode: 200, body: makeInventoryJson(t2, "second") },
    );

    await expect(runner.runOnce()).resolves.toBe(true);
    await expect(runner.runOnce()).resolves.toBe(true);

    expect(h.readGameAuthz).toHaveBeenCalledTimes(1);
    expect(h.httpsCalls).toEqual([
      `https://api.warframe.com/api/inventory.php${AUTHZ_1}`,
      `https://api.warframe.com/api/inventory.php${AUTHZ_1}`,
    ]);
    expect(JSON.parse(fs.readFileSync(helperInventoryPath(), "utf8")).Marker).toBe("second");
  });

  it("drops cached auth when DE rejects it with non-inventory HTTP 200 and rescans memory", async () => {
    const t1 = Date.UTC(2026, 11, 24, 18, 0, 0);
    const t2 = Date.UTC(2026, 11, 24, 18, 10, 0);
    h.readGameAuthz
      .mockResolvedValueOnce({
        authz: AUTHZ_1,
        reason: "ok-1x",
        processKey: "linux:1001:55555",
      })
      .mockResolvedValueOnce({
        authz: AUTHZ_2,
        reason: "ok-1x",
        processKey: "linux:1001:55555",
      });
    h.httpsResponses.push(
      { statusCode: 200, body: makeInventoryJson(t1, "first") },
      { statusCode: 200, body: "Login failed" },
      { statusCode: 200, body: "Login failed" },
      { statusCode: 200, body: makeInventoryJson(t2, "rescanned") },
    );

    await expect(runner.runOnce()).resolves.toBe(true);
    await expect(runner.runOnce()).resolves.toBe(true);

    expect(h.readGameAuthz).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.readFileSync(helperInventoryPath(), "utf8")).Marker).toBe("rescanned");
  });

  it("falls back to a newer resident inventory JSON in memory when auth crumbs are absent", async () => {
    const oldTime = Date.UTC(2026, 11, 24, 0, 6, 31);
    const freshTime = Date.UTC(2026, 11, 24, 18, 21, 9);
    const oldJson = makeInventoryJson(oldTime, "stale");
    const freshJson = makeInventoryJson(freshTime, "from-ram");
    fs.mkdirSync(path.dirname(helperInventoryPath()), { recursive: true });
    fs.writeFileSync(helperInventoryPath(), oldJson);

    h.readGameAuthz.mockImplementation(async (visitor?: MemoryScanVisitor) => {
      await feedMemoryCopy(visitor, freshJson);
      return { authz: null, reason: "crumbs-not-found", processKey: "linux:1001:55555" };
    });

    await expect(runner.runOnce()).resolves.toBe(true);
    expect(fs.readFileSync(helperInventoryPath(), "utf8")).toBe(freshJson);
    expect(fs.statSync(helperInventoryPath()).mtimeMs).toBeCloseTo(freshTime, -3);
    expect(h.rebindInventorySnapshotIfSameAccount).toHaveBeenCalledTimes(1);
    expect(runner.getStatus().lastRunOk).toBe(true);
  });

  it("does not overwrite a newer disk inventory with an older in-memory copy", async () => {
    const diskTime = Date.UTC(2026, 11, 24, 19, 0, 0);
    const oldRamTime = Date.UTC(2026, 11, 24, 18, 0, 0);
    const diskJson = makeInventoryJson(diskTime, "newer-disk");
    const ramJson = makeInventoryJson(oldRamTime, "older-ram");
    fs.mkdirSync(path.dirname(helperInventoryPath()), { recursive: true });
    fs.writeFileSync(helperInventoryPath(), diskJson);

    h.readGameAuthz.mockImplementation(async (visitor?: MemoryScanVisitor) => {
      await feedMemoryCopy(visitor, ramJson);
      return { authz: null, reason: "crumbs-not-found", processKey: "linux:1001:55555" };
    });

    await expect(runner.runOnce()).resolves.toBe(false);
    expect(fs.readFileSync(helperInventoryPath(), "utf8")).toBe(diskJson);
  });

  it("adopts fresher mission-end game memory snapshots and notifies onRunComplete", async () => {
    const t1 = Date.UTC(2026, 11, 24, 18, 0, 0);
    const t2 = Date.UTC(2026, 11, 24, 18, 25, 0);
    const onRunComplete = vi.fn();
    fs.mkdirSync(path.dirname(helperInventoryPath()), { recursive: true });
    fs.writeFileSync(helperInventoryPath(), makeInventoryJson(t1, "old"));
    fs.utimesSync(helperInventoryPath(), Date.now() / 1000, Date.now() / 1000);

    runner.startPolling(600_000, onRunComplete);

    const freshJson = makeInventoryJson(t2, "mission-end");
    const copy = {
      syncId: syncOid(t2),
      syncTime: t2,
      rawJson: freshJson,
      inventory: JSON.parse(freshJson) as Record<string, unknown>,
    };
    expect(runner.adoptMemoryInventory(copy)).toBe(true);
    expect(fs.readFileSync(helperInventoryPath(), "utf8")).toBe(freshJson);
    expect(onRunComplete).toHaveBeenCalledWith(true);

    // Repeating the same sync timestamp is a no-op.
    expect(runner.adoptMemoryInventory(copy)).toBe(false);
  });

  it("refreshes on runAfterInventorySync when auth is uncached and respects cooldown", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 24, 20, 0, 0);
    vi.setSystemTime(now);
    fs.mkdirSync(path.dirname(helperInventoryPath()), { recursive: true });
    fs.writeFileSync(helperInventoryPath(), makeInventoryJson(now - 30_000, "recent"));
    fs.utimesSync(helperInventoryPath(), (now - 30_000) / 1000, (now - 30_000) / 1000);

    h.readGameAuthz.mockResolvedValue({
      authz: AUTHZ_1,
      reason: "ok-1x",
      processKey: "linux:1001:55555",
    });
    h.httpsResponses.push({ statusCode: 200, body: makeInventoryJson(now, "synced") });

    runner.startPolling(600_000);
    expect(h.readGameAuthz).not.toHaveBeenCalled();

    runner.runAfterInventorySync();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.readGameAuthz).toHaveBeenCalledTimes(1);

    // Second signal within cooldown (and with cached auth + fresh disk) is ignored.
    runner.runAfterInventorySync();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.httpsCalls).toHaveLength(1);
    vi.useRealTimers();
  });

  it("drops cached auth and retries on runAfterGameLogin after Warframe restarts", async () => {
    vi.useFakeTimers();
    const t1 = Date.UTC(2026, 11, 24, 18, 0, 0);
    const t2 = Date.UTC(2026, 11, 24, 18, 3, 0);
    vi.setSystemTime(t1);

    h.readGameAuthz
      .mockResolvedValueOnce({
        authz: AUTHZ_1,
        reason: "ok-1x",
        processKey: "linux:1001:55555",
      })
      .mockResolvedValueOnce({
        authz: AUTHZ_2,
        reason: "ok-1x",
        processKey: "linux:2002:66666",
      });
    h.httpsResponses.push(
      { statusCode: 200, body: makeInventoryJson(t1, "session-1") },
      { statusCode: 200, body: makeInventoryJson(t2, "session-2") },
    );

    runner.startPolling(600_000);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.readGameAuthz).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(helperInventoryPath(), "utf8")).Marker).toBe("session-1");

    // Game restarts with a new PID/starttime within the 10-minute poll window.
    vi.setSystemTime(t2);
    h.processKey = "linux:2002:66666";
    runner.runAfterGameLogin();
    await vi.advanceTimersByTimeAsync(300);

    expect(h.readGameAuthz).toHaveBeenCalledTimes(2);
    expect(h.httpsCalls).toEqual([
      `https://api.warframe.com/api/inventory.php${AUTHZ_1}`,
      `https://api.warframe.com/api/inventory.php${AUTHZ_2}`,
    ]);
    expect(JSON.parse(fs.readFileSync(helperInventoryPath(), "utf8")).Marker).toBe("session-2");
    vi.useRealTimers();
  });
});
