import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withScope } from "./logger";
import { normalizeErrorMessage } from "../config/shared/errors";
import { DebugLineGate } from "./debugLineFilter";

const log = withScope("protonDebugstr");

/** Warframe's Steam app id - names Proton's default log file. */
const WARFRAME_STEAM_APP_ID = "230410";
const POLL_INTERVAL_MS = 250;
const MAX_READ_BYTES = 256 * 1024;
const MAX_READ_LOOPS_PER_TICK = 8;
// Require recent growth so a stale Proton log cannot suppress file polling.
const ACTIVE_WINDOW_MS = 30_000;

const PROTON_LOG_PREFIX = `steam-${WARFRAME_STEAM_APP_ID}`;
const PROTON_LOG_RE = new RegExp(`^steam-${WARFRAME_STEAM_APP_ID}(?:-.+)?\\.log$`);
const PATH_RESCAN_INTERVAL_MS = 2_000;

export function resolveProtonLogPath(homeDir = os.homedir()): string {
  const override = process.env.WFHELPER_PROTON_LOG?.trim();
  if (override) return override;
  const fallback = path.join(homeDir, `${PROTON_LOG_PREFIX}.log`);
  try {
    let bestPath: string | null = null;
    let bestMtime = -1;
    for (const entry of fs.readdirSync(homeDir)) {
      if (!PROTON_LOG_RE.test(entry)) continue;
      const full = path.join(homeDir, entry);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.mtimeMs > bestMtime) {
          bestMtime = stat.mtimeMs;
          bestPath = full;
        }
      } catch {
        // file disappeared between readdir and stat
      }
    }
    return bestPath ?? fallback;
  } catch {
    return fallback;
  }
}

// Support both modern warn:seh and legacy trace:debugstr escaped payloads.
const DEBUGSTR_OPEN_RE = /(?:trace|warn):(?:debugstr|seh):OutputDebugString[AW]\s+(L?)"/;

interface ParsedDebugstr {
  text: string;
  // Wine cuts messages at ~290 chars and appends "..." after the closing quote.
  truncated: boolean;
}

function isHexDigit(c: string | undefined): boolean {
  return c !== undefined && /[0-9a-fA-F]/.test(c);
}

// ANSI payloads escape non-printables per byte - collect bytes, then decode
// utf8 so multi-byte glyphs (platform markers, U+E000) match the DBWIN path.
function unescapeAnsi(esc: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < esc.length; i++) {
    const c = esc[i];
    if (c !== "\\") {
      bytes.push(esc.charCodeAt(i));
      continue;
    }
    const next = esc[i + 1];
    if (next === "n") {
      bytes.push(10);
      i += 1;
    } else if (next === "r") {
      bytes.push(13);
      i += 1;
    } else if (next === "t") {
      bytes.push(9);
      i += 1;
    } else if (next === '"') {
      bytes.push(34);
      i += 1;
    } else if (next === "\\") {
      bytes.push(92);
      i += 1;
    } else if (next === "x" && isHexDigit(esc[i + 2]) && isHexDigit(esc[i + 3])) {
      bytes.push(parseInt(esc.slice(i + 2, i + 4), 16));
      i += 3;
    } else {
      bytes.push(92); // stray backslash - keep literally
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

// Wide payloads escape non-printables as UTF-16 code units (up to 4 hex digits).
function unescapeWide(esc: string): string {
  let out = "";
  for (let i = 0; i < esc.length; i++) {
    const c = esc[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const next = esc[i + 1];
    if (next === "n") {
      out += "\n";
      i += 1;
    } else if (next === "r") {
      out += "\r";
      i += 1;
    } else if (next === "t") {
      out += "\t";
      i += 1;
    } else if (next === '"') {
      out += '"';
      i += 1;
    } else if (next === "\\") {
      out += "\\";
      i += 1;
    } else if (next === "x" && isHexDigit(esc[i + 2]) && isHexDigit(esc[i + 3])) {
      let digits = 2;
      if (isHexDigit(esc[i + 4]) && isHexDigit(esc[i + 5])) digits = 4;
      out += String.fromCharCode(parseInt(esc.slice(i + 2, i + 2 + digits), 16));
      i += 1 + digits;
    } else {
      out += "\\";
    }
  }
  return out;
}

/** Extract the OutputDebugString payload from a wine trace line, or null. */
export function parseWineDebugstr(raw: string): ParsedDebugstr | null {
  if (!raw.includes("OutputDebugString")) return null;
  const m = DEBUGSTR_OPEN_RE.exec(raw);
  if (!m) return null;
  const open = m.index + m[0].length;
  const trimmed = raw.trimEnd();
  const close = trimmed.lastIndexOf('"');
  if (close < open) return null; // no closing quote - malformed, skip
  const payload = trimmed.slice(open, close);
  return {
    text: m[1] === "L" ? unescapeWide(payload) : unescapeAnsi(payload),
    truncated: trimmed.slice(close + 1) === "...",
  };
}

/** Treat truncation as a fresh session and ignore an existing stale file on attach. */
export class ProtonLogTail {
  private logPath: string;
  private readonly resolvePath: (() => string) | null;
  private lastPathCheckAt = 0;
  private offset = 0;
  private remainder = "";
  private fd: number | null = null;
  private state: "init" | "tailing" | "missing" = "init";
  private lastGrowthAt = 0;
  private readonly buffer = Buffer.alloc(MAX_READ_BYTES);

  constructor(
    logPathOrResolver: string | (() => string),
    private readonly onLine: (raw: string) => void,
  ) {
    if (typeof logPathOrResolver === "function") {
      this.resolvePath = logPathOrResolver;
      this.logPath = logPathOrResolver();
    } else {
      this.resolvePath = null;
      this.logPath = logPathOrResolver;
    }
  }

  /** True while the log grew recently - the liveness signal for isActive. */
  isFresh(now: number): boolean {
    return this.lastGrowthAt > 0 && now - this.lastGrowthAt < ACTIVE_WINDOW_MS;
  }

  poll(now = Date.now()): void {
    if (this.resolvePath && now - this.lastPathCheckAt >= PATH_RESCAN_INTERVAL_MS) {
      this.lastPathCheckAt = now;
      const nextPath = this.resolvePath();
      if (nextPath !== this.logPath) {
        log.info("[ProtonLog] switching tail to", nextPath);
        this.closeFd();
        this.logPath = nextPath;
        this.offset = 0;
        this.remainder = "";
        this.state = "tailing";
      }
    }
    let size: number;
    try {
      size = fs.statSync(this.logPath).size;
    } catch {
      // Log absent (or deleted). A later appearance is a fresh Proton launch.
      this.closeFd();
      this.state = "missing";
      this.offset = 0;
      this.remainder = "";
      return;
    }

    if (this.state === "init") {
      this.offset = size;
      this.state = "tailing";
      return;
    }
    this.state = "tailing";

    if (size < this.offset) {
      this.closeFd();
      this.offset = 0;
      this.remainder = "";
    }
    if (size === this.offset) return;

    try {
      if (this.fd == null) this.fd = fs.openSync(this.logPath, "r");
      let loops = 0;
      while (loops < MAX_READ_LOOPS_PER_TICK) {
        const bytesRead = fs.readSync(this.fd, this.buffer, 0, this.buffer.length, this.offset);
        if (!bytesRead) {
          // Path says there is more but the fd sees EOF - the file was
          // replaced under us; reopen on the next poll.
          this.closeFd();
          break;
        }
        this.offset += bytesRead;
        this.lastGrowthAt = now;
        this.consume(this.buffer.subarray(0, bytesRead).toString("utf8"));
        if (bytesRead < this.buffer.length) break;
        loops += 1;
      }
    } catch (error) {
      this.closeFd();
      log.error("[ProtonLog] read error:", normalizeErrorMessage(error));
    }
  }

  close(): void {
    this.closeFd();
    this.remainder = "";
  }

  private closeFd(): void {
    if (this.fd == null) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      // ignore close errors
    }
    this.fd = null;
  }

  private consume(chunk: string): void {
    const merged = this.remainder + chunk;
    const lines = merged.split(/\r?\n/);
    this.remainder = lines.pop() || "";
    for (const line of lines) {
      if (line) this.onLine(line);
    }
  }
}

let tail: ProtonLogTail | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** Mirrors isDbwinActive(): true while real-time lines are flowing. */
export function isProtonDebugstrActive(): boolean {
  return tail !== null && tail.isFresh(Date.now());
}

const TRUNCATED_RIVEN_DIALOG_RE =
  /Dialog::CreateOkCancel\(description=(?:Вы уверены, что хотите изме|Создать выбранный мод Разлом|Are you sure you want to cycle |Cycle Riven into current selection\?)/;

export function startProtonDebugstrMonitor(onLine: (line: string) => void): void {
  if (tail) return;

  const logPath = resolveProtonLogPath();
  const gate = new DebugLineGate();
  tail = new ProtonLogTail(resolveProtonLogPath, (raw) => {
    const parsed = parseWineDebugstr(raw);
    if (!parsed) return;
    // Wine cuts long messages (trade dialog blobs and Cyrillic dialogs whose
    // UTF-8 bytes escape as \xHH). Forward truncated riven dialogs because
    // rivenStateMachine skips file-poll lines while the real-time stream runs.
    if (parsed.truncated && !TRUNCATED_RIVEN_DIALOG_RE.test(parsed.text)) return;
    if (!gate.wants(parsed.text, Date.now())) return;
    onLine(parsed.text);
  });

  if (fs.existsSync(logPath)) {
    log.info("[ProtonLog] tailing", logPath, "for real-time triggers");
  } else {
    log.info(
      "[ProtonLog] no log at",
      logPath,
      "- real-time triggers off; add PROTON_LOG=1 %command% to Warframe's Steam launch options",
    );
  }

  pollTimer = setInterval(() => tail?.poll(), POLL_INTERVAL_MS);
  if (typeof (pollTimer as NodeJS.Timeout)?.unref === "function") {
    (pollTimer as NodeJS.Timeout).unref();
  }
  tail.poll();
}

export function stopProtonDebugstrMonitor(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (tail) {
    tail.close();
    tail = null;
  }
}
