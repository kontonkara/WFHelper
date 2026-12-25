// Proton often keeps fewer than Sainan's three copies, so accept a unique leading match.
import fs from "node:fs";

import { withScope } from "./logger";

const log = withScope("gameMemory");

const ACCOUNT_ID_MARKERS = [Buffer.from("?accountId="), Buffer.from("&accountId=")] as const;
const NONCE_FIRST_MARKERS = [Buffer.from("?nonce="), Buffer.from("&nonce=")] as const;
const UTF16_ACCOUNT_ID_MARKERS = [
  Buffer.from("?accountId=", "utf16le"),
  Buffer.from("&accountId=", "utf16le"),
] as const;
const LOGIN_JSON_NONCE_MARKER = Buffer.from('"Nonce":');
const LOGIN_JSON_WINDOW_BYTES = 8192;
const LOGIN_JSON_ACCOUNT_ID_RE =
  /"(?:id|accountId)"\s*:\s*(?:"([0-9a-f]{24})"|\{\s*"\$oid"\s*:\s*"([0-9a-f]{24})"\s*\})/gi;
const MAX_QUERY_SCAN_BYTES = 512;
const MAX_UTF16_URL_CHARS = 256;
const CHUNK = 16 * 1024 * 1024;
// Keep both URL auth strings and login JSON id/Nonce pairs whole across chunk boundaries.
const OVERLAP = 8192;
const ACCOUNT_ID_LEN = 24; // DE account ids are 24-hex Mongo ObjectIds
const NONCE_SEP = "&nonce=";
const NONCE_SEP_BUF = Buffer.from(NONCE_SEP);
const ACCOUNT_ID_PARAM_BUF = Buffer.from("&accountId=");
const MIN_NONCE_DIGITS = 5;
const MAX_NONCE_DIGITS = 24;
// start-end perms offset dev inode [pathname]
const MAPS_LINE = /^([0-9a-f]+)-([0-9a-f]+) (\S{4}) \S+ \S+ +\S+(?:\s+(.*))?$/;
const MAX_REGION_BYTES = 4 * 1024 * 1024 * 1024; // reserve guard, never a real heap

interface AuthzScanDiagnostics {
  truncated: number;
  invalidAccountId: number;
  missingNonce: number;
  emptyNonce: number;
  nonceTooLong: number;
}

type AuthzParseResult =
  | { authz: string; rejection: null }
  | { authz: null; rejection: keyof AuthzScanDiagnostics };

export function createAuthzScanDiagnostics(): AuthzScanDiagnostics {
  return {
    truncated: 0,
    invalidAccountId: 0,
    missingNonce: 0,
    emptyNonce: 0,
    nonceTooLong: 0,
  };
}

function isUrlQueryByte(byte: number): boolean {
  return (
    byte > 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x27 && byte !== 0x3c && byte !== 0x3e
  );
}

function isHexByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x46) ||
    (byte >= 0x61 && byte <= 0x66)
  );
}

function findQueryStringEnd(view: Buffer, from: number, limit: number): number {
  const end = Math.min(view.length, from + limit);
  let p = from;
  while (p < end && isUrlQueryByte(view[p])) p++;
  return p;
}

function parseNonceDigits(
  view: Buffer,
  start: number,
  limit = view.length,
): AuthzParseResult & {
  nonce?: string;
  end?: number;
} {
  let p = start;
  let nonce = "";
  while (p < limit && nonce.length < MAX_NONCE_DIGITS) {
    const c = view[p];
    if (c < 0x30 || c > 0x39) break; // not a digit
    nonce += String.fromCharCode(c);
    p++;
  }
  if (nonce.length === 0) {
    return { authz: null, rejection: p === limit ? "truncated" : "emptyNonce" };
  }
  if (p < limit && view[p] >= 0x30 && view[p] <= 0x39) {
    return { authz: null, rejection: "nonceTooLong" };
  }
  return { authz: nonce, rejection: null, nonce, end: p };
}

function parseAuthzCandidate(view: Buffer, at: number, markerLength: number): AuthzParseResult {
  const idStart = at + markerLength;
  const idEnd = idStart + ACCOUNT_ID_LEN;
  if (idEnd > view.length) return { authz: null, rejection: "truncated" };
  const accountId = view.toString("latin1", idStart, idEnd);
  if (!/^[0-9a-f]{24}$/i.test(accountId)) {
    return { authz: null, rejection: "invalidAccountId" };
  }
  if (idEnd + NONCE_SEP.length > view.length) {
    return { authz: null, rejection: "truncated" };
  }
  let nonceStart = -1;
  if (view.toString("latin1", idEnd, idEnd + NONCE_SEP.length) === NONCE_SEP) {
    nonceStart = idEnd + NONCE_SEP.length;
  } else if (view[idEnd] === 0x26) {
    // Allow intervening query parameters between accountId and nonce in the same URL.
    const queryEnd = findQueryStringEnd(view, idEnd, MAX_QUERY_SCAN_BYTES);
    const sepAt = view.subarray(idEnd, queryEnd).indexOf(NONCE_SEP_BUF);
    if (sepAt !== -1) nonceStart = idEnd + sepAt + NONCE_SEP.length;
  }
  if (nonceStart < 0) {
    return { authz: null, rejection: "missingNonce" };
  }
  const parsedNonce = parseNonceDigits(view, nonceStart);
  if (!parsedNonce.nonce) {
    return { authz: null, rejection: parsedNonce.rejection! };
  }
  return {
    authz: `?accountId=${accountId.toLowerCase()}&nonce=${parsedNonce.nonce}`,
    rejection: null,
  };
}

function scanNonceFirstQueryAuthz(view: Buffer, counts: Map<string, number>): void {
  for (const marker of NONCE_FIRST_MARKERS) {
    let idx = 0;
    while ((idx = view.indexOf(marker, idx)) !== -1) {
      const nonceStart = idx + marker.length;
      const parsedNonce = parseNonceDigits(view, nonceStart);
      const afterNonce = parsedNonce.end ?? nonceStart;
      if (parsedNonce.nonce && afterNonce < view.length && view[afterNonce] === 0x26) {
        const queryEnd = findQueryStringEnd(view, afterNonce, MAX_QUERY_SCAN_BYTES);
        const paramAt = view.subarray(afterNonce, queryEnd).indexOf(ACCOUNT_ID_PARAM_BUF);
        if (paramAt !== -1) {
          const idStart = afterNonce + paramAt + ACCOUNT_ID_PARAM_BUF.length;
          const idEnd = idStart + ACCOUNT_ID_LEN;
          if (idEnd <= queryEnd && (idEnd === queryEnd || !isHexByte(view[idEnd]))) {
            const accountId = view.toString("latin1", idStart, idEnd);
            if (/^[0-9a-f]{24}$/i.test(accountId)) {
              const authz = `?accountId=${accountId.toLowerCase()}&nonce=${parsedNonce.nonce}`;
              counts.set(authz, (counts.get(authz) ?? 0) + 1);
            }
          }
        }
      }
      idx += marker.length;
    }
  }
}

const utf16Scratch = Buffer.allocUnsafe(MAX_UTF16_URL_CHARS);

function scanUtf16Authz(view: Buffer, counts: Map<string, number>): void {
  for (let m = 0; m < UTF16_ACCOUNT_ID_MARKERS.length; m++) {
    const marker = UTF16_ACCOUNT_ID_MARKERS[m];
    const asciiMarkerLen = ACCOUNT_ID_MARKERS[m].length;
    let idx = 0;
    while ((idx = view.indexOf(marker, idx)) !== -1) {
      let outLen = 0;
      for (let p = idx; p + 1 < view.length && outLen < MAX_UTF16_URL_CHARS; p += 2) {
        if (view[p + 1] !== 0) break;
        const lo = view[p];
        if (!isUrlQueryByte(lo)) break;
        utf16Scratch[outLen++] = lo;
      }
      if (outLen > asciiMarkerLen) {
        const parsed = parseAuthzCandidate(utf16Scratch.subarray(0, outLen), 0, asciiMarkerLen);
        if (parsed.authz !== null) {
          counts.set(parsed.authz, (counts.get(parsed.authz) ?? 0) + 1);
        }
      }
      idx += marker.length;
    }
  }
}

function isJsonTextByte(byte: number): boolean {
  return (byte >= 0x20 && byte < 0x7f) || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function scanBufferForLoginJsonAuthz(view: Buffer, counts: Map<string, number>): void {
  let idx = 0;
  while ((idx = view.indexOf(LOGIN_JSON_NONCE_MARKER, idx)) !== -1) {
    let p = idx + LOGIN_JSON_NONCE_MARKER.length;
    const nonceLimit = Math.min(view.length, p + MAX_NONCE_DIGITS + 8);
    while (p < nonceLimit && (view[p] === 0x20 || view[p] === 0x09)) p++;
    const quoted = p < nonceLimit && view[p] === 0x22;
    if (quoted) p++;
    const parsedNonce = parseNonceDigits(view, p, nonceLimit);
    const quoteClosed =
      !quoted || (parsedNonce.end !== undefined && view[parsedNonce.end] === 0x22);
    if (parsedNonce.nonce && parsedNonce.nonce.length >= MIN_NONCE_DIGITS && quoteClosed) {
      const floor = Math.max(0, idx - LOGIN_JSON_WINDOW_BYTES);
      const ceil = Math.min(view.length, idx + LOGIN_JSON_WINDOW_BYTES);
      let winStart = idx;
      while (winStart > floor && isJsonTextByte(view[winStart - 1])) winStart--;
      let winEnd = idx + LOGIN_JSON_NONCE_MARKER.length;
      while (winEnd < ceil && isJsonTextByte(view[winEnd])) winEnd++;
      const text = view.toString("latin1", winStart, winEnd);
      const nonceRel = idx - winStart;
      let bestId: string | null = null;
      let bestDist = Infinity;
      let bestBefore = false;
      LOGIN_JSON_ACCOUNT_ID_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LOGIN_JSON_ACCOUNT_ID_RE.exec(text)) !== null) {
        const accountId = match[1] ?? match[2];
        if (!accountId) continue;
        const dist = Math.abs(match.index - nonceRel);
        const before = match.index < nonceRel;
        if (dist < bestDist || (dist === bestDist && before && !bestBefore)) {
          bestDist = dist;
          bestBefore = before;
          bestId = accountId;
        }
      }
      if (bestId) {
        const authz = `?accountId=${bestId.toLowerCase()}&nonce=${parsedNonce.nonce}`;
        counts.set(authz, (counts.get(authz) ?? 0) + 1);
      }
    }
    idx += LOGIN_JSON_NONCE_MARKER.length;
  }
}

function tally(
  result: AuthzParseResult,
  diagnostics: AuthzScanDiagnostics | undefined,
): string | null {
  if (result.rejection && diagnostics) diagnostics[result.rejection] += 1;
  return result.authz;
}

/** Parse the auth string at a marker hit, or null when the offset is not one. */
export function parseAuthzAt(
  view: Buffer,
  at: number,
  diagnostics?: AuthzScanDiagnostics,
): string | null {
  const marker = ACCOUNT_ID_MARKERS.find((candidate) =>
    view.subarray(at, at + candidate.length).equals(candidate),
  );
  if (!marker) return null;
  return tally(parseAuthzCandidate(view, at, marker.length), diagnostics);
}

export function scanBufferForAuthz(
  view: Buffer,
  counts: Map<string, number>,
  diagnostics?: AuthzScanDiagnostics,
  fallbackCounts?: Map<string, number>,
): number {
  let markerHits = 0;
  for (const marker of ACCOUNT_ID_MARKERS) {
    let idx = 0;
    while ((idx = view.indexOf(marker, idx)) !== -1) {
      markerHits += 1;
      // parseAuthzAt re-derives the marker; the loop already knows it, and this
      // runs once per hit across every readable page of a multi-GB process.
      const authz = tally(parseAuthzCandidate(view, idx, marker.length), diagnostics);
      if (authz !== null) counts.set(authz, (counts.get(authz) ?? 0) + 1);
      idx += marker.length;
    }
  }
  scanNonceFirstQueryAuthz(view, counts);
  scanUtf16Authz(view, counts);
  if (fallbackCounts) scanBufferForLoginJsonAuthz(view, fallbackCounts);
  return markerHits;
}

// Pick a unique most-frequent match; equal leaders are not safe to use.
export function bestAuthz(counts: Map<string, number>): {
  authz: string | null;
  hits: number;
  ambiguous: boolean;
} {
  let authz: string | null = null;
  let hits = 0;
  let ambiguous = false;
  for (const [k, v] of counts) {
    if (v > hits) {
      authz = k;
      hits = v;
      ambiguous = false;
    } else if (v === hits && v > 0) {
      ambiguous = true;
    }
  }
  return { authz: ambiguous ? null : authz, hits, ambiguous };
}

export interface ScannableRegion {
  start: number;
  end: number;
}

export interface ProcessMemoryReader {
  read(address: number, out: Buffer): Promise<number>;
  readableSpan?(address: number, limit: number): ScannableRegion | null;
}

export function spanAround(
  ascending: Iterable<ScannableRegion>,
  address: number,
  limit: number,
): ScannableRegion | null {
  let run: ScannableRegion | null = null;
  for (const region of ascending) {
    if (run !== null && region.start === run.end) {
      run.end = region.end;
    } else {
      if (run !== null && run.end > address) break;
      if (region.start > address) return null;
      run = { start: region.start, end: region.end };
    }
    if (run.end >= address + limit) break;
  }
  if (run === null || address < run.start || address >= run.end) return null;
  return { start: Math.max(run.start, address - limit), end: Math.min(run.end, address + limit) };
}

/** One consumer of a game-memory walk. Chunks of a region overlap by OVERLAP bytes. */
export interface MemoryScanVisitor {
  chunk(view: Buffer, address: number, region: ScannableRegion): void;
  /** Runs once per scanned process before its handle closes. */
  finish?(reader: ProcessMemoryReader): Promise<void>;
  /** Linux only: rescan private file-backed mappings after an empty anonymous pass. */
  wantsWiderScan?(): boolean;
}

interface LinuxMemoryScan {
  /** "process-not-found" or "mem-open-<code>"; null once the scan ran. */
  failure: string | null;
  processKey: string | null;
  regions: number;
  bytes: number;
}

// The auth string is built at runtime, so it only ever lives in private writable
// memory. Reading /dev/ or special mappings faults the driver and stalls the game.
export function scannableRegionFromMapsLine(
  line: string,
  widen = false,
  fileBackedOnly = false,
): ScannableRegion | null {
  const m = line.match(MAPS_LINE);
  if (!m) return null;
  const perms = m[3];
  if (perms[0] !== "r" || perms[1] !== "w" || perms[3] !== "p") return null;
  const path = (m[4] ?? "").trim();
  if (path.startsWith("/dev/")) return null;
  if (path.startsWith("[vvar") || path === "[vdso]" || path === "[vsyscall]") return null;
  if (!widen && path !== "") return null;
  if (fileBackedOnly && path === "") return null;
  const start = parseInt(m[1], 16);
  const end = parseInt(m[2], 16);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return null;
  if (end - start > MAX_REGION_BYTES) return null;
  return { start, end };
}

function* scannableRegions(
  lines: string[],
  widen: boolean,
  fileBackedOnly = false,
): Generator<ScannableRegion> {
  for (const line of lines) {
    const region = scannableRegionFromMapsLine(line, widen, fileBackedOnly);
    if (region) yield region;
  }
}

function readProcessVmRssKb(pid: string): number {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function findWarframePid(): number | null {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return null;
  }
  let bestPid: number | null = null;
  let bestRss = -1;
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      // Match only Warframe.x64* (comm truncates to 15 chars) so unrelated scripts
      // containing "warframe" or zombie processes with 0 RSS cannot shadow the game.
      const comm = fs.readFileSync(`/proc/${e}/comm`, "utf8").trim().toLowerCase();
      if (!comm.startsWith("warframe.x64")) continue;
      const rss = readProcessVmRssKb(e);
      if (rss > bestRss) {
        bestRss = rss;
        bestPid = Number(e);
      }
    } catch {
      // process exited between readdir and read
    }
  }
  return bestPid;
}

function readProcessStartTimeLinux(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return null;
    // Field 22 (starttime) is index 19 in the fields after ") " (starting at field 3).
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    const startTicks = fields[19];
    return startTicks && /^\d+$/.test(startTicks) ? startTicks : null;
  } catch {
    return null;
  }
}

function processKeyForPidLinux(pid: number): string {
  const startTime = readProcessStartTimeLinux(pid);
  return startTime ? `linux:${pid}:${startTime}` : `linux:${pid}`;
}

/** Unique identity for the live Warframe process on Linux, or null if closed. */
export function getWarframeProcessKeyLinux(): string | null {
  const pid = findWarframePid();
  return pid ? processKeyForPidLinux(pid) : null;
}

interface AuthzResult {
  authz: string | null;
  // "ok-Nx", "process-not-found", "mem-open-EACCES", "crumbs-not-found"
  reason: string;
  processKey: string | null;
}

/** Walks the game's private writable memory through /proc/<pid>/mem, read-only. */
export async function scanGameMemoryLinux(visitor: MemoryScanVisitor): Promise<LinuxMemoryScan> {
  const pid = findWarframePid();
  if (!pid) return { failure: "process-not-found", processKey: null, regions: 0, bytes: 0 };
  const processKey = processKeyForPidLinux(pid);

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(`/proc/${pid}/mem`, "r");
  } catch (e) {
    return {
      failure: `mem-open-${(e as NodeJS.ErrnoException).code}`,
      processKey,
      regions: 0,
      bytes: 0,
    };
  }

  const buf = Buffer.allocUnsafe(CHUNK);
  let chunkNo = 0;
  let regions = 0;
  let bytes = 0;
  let maps: string[] = [];
  let widened = false;

  const scanPass = async (lines: string[], widen: boolean, fileBackedOnly = false) => {
    for (const region of scannableRegions(lines, widen, fileBackedOnly)) {
      regions += 1;
      for (let addr = region.start; addr < region.end; addr += CHUNK - OVERLAP) {
        const len = Math.min(CHUNK, region.end - addr);
        let n: number;
        try {
          ({ bytesRead: n } = await fh.read(buf, 0, len, addr));
        } catch {
          continue; // uncommitted / guard page
        }
        if (!n) continue;
        bytes += n;
        visitor.chunk(buf.subarray(0, n), addr, region);
        if (++chunkNo % 8 === 0) await new Promise((r) => setImmediate(r));
      }
    }
  };

  const reader: ProcessMemoryReader = {
    async read(address, out) {
      try {
        return (await fh.read(out, 0, out.length, address)).bytesRead;
      } catch {
        return 0;
      }
    },
    readableSpan(address, limit) {
      return spanAround(scannableRegions(maps, widened), address, limit);
    },
  };

  try {
    maps = (await fs.promises.readFile(`/proc/${pid}/maps`, "utf8")).split("\n");
    await scanPass(maps, false);
    if (visitor.wantsWiderScan?.()) {
      log.info("No match in anonymous memory - widening to private file-backed regions");
      widened = true;
      await scanPass(maps, true, true);
    }
    await visitor.finish?.(reader);
  } finally {
    await fh.close();
  }
  return { failure: null, processKey, regions, bytes };
}

// Scan the running game's memory and return its ?accountId=...&nonce=... query.
// Async + chunked so the ~GBs of committed memory never block the main thread.
export async function readGameAuthz(extraVisitor?: MemoryScanVisitor): Promise<AuthzResult> {
  const counts = new Map<string, number>();
  const jsonCounts = new Map<string, number>();
  const diagnostics = createAuthzScanDiagnostics();
  let markerHits = 0;
  const scan = await scanGameMemoryLinux({
    chunk: (view, address, region) => {
      markerHits += scanBufferForAuthz(view, counts, diagnostics, jsonCounts);
      extraVisitor?.chunk(view, address, region);
    },
    finish: extraVisitor?.finish ? (reader) => extraVisitor.finish!(reader) : undefined,
    wantsWiderScan: () => counts.size === 0 && jsonCounts.size === 0,
  });
  if (scan.failure) return { authz: null, reason: scan.failure, processKey: scan.processKey };

  const activeCounts = counts.size > 0 ? counts : jsonCounts;
  const scanned = `${scan.regions} regions, ${Math.round(scan.bytes / (1024 * 1024))} MB`;
  if (activeCounts.size === 0) {
    // Same breakdown the Windows scan reports: markers with no usable string
    // means the shape changed, no markers at all means we looked in the wrong place.
    log.warn(
      `No auth crumbs found: markers=${markerHits}, scanned=${scanned}, ` +
        `rejects=${JSON.stringify(diagnostics)}`,
    );
    return { authz: null, reason: "crumbs-not-found", processKey: scan.processKey };
  }
  const { authz, hits, ambiguous } = bestAuthz(activeCounts);
  if (ambiguous) {
    log.warn(`Multiple auth matches share the highest frequency (${hits}) - refusing all`);
    return { authz: null, reason: "crumbs-ambiguous", processKey: scan.processKey };
  }
  if (activeCounts.size > 1)
    log.warn(`Multiple distinct auth matches (${activeCounts.size}) - using the most frequent`);
  log.info(`Auth match found ${hits}x (scanned ${scanned})`);
  return { authz, reason: `ok-${hits}x`, processKey: scan.processKey };
}
