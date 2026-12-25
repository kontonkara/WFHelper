import { withScope } from "./logger";
import type { GameInventoryCopy } from "./gameMemoryInventory";
import type { InventorySource } from "../config/shared/inventorySource";

const log = withScope("inventorySync");

export interface InventorySyncRunner {
  startPolling: (intervalMs?: number, onRunComplete?: (ok: boolean) => void) => void;
  stopPolling: () => void;
  runAfterGameLogin: () => void;
  runAfterInventorySync?: () => void;
  adoptMemoryInventory?: (copy: GameInventoryCopy) => boolean;
}

export interface InventorySyncDeps {
  runner: InventorySyncRunner;
  getSource: () => InventorySource;
  isAutoSyncEnabled: () => boolean;
  onRunComplete: (ok: boolean) => void;
}

/** Automatic acquisition belongs to the helper source alone - a manually
 *  imported or AlecaFrame file must never be replaced behind the user's back. */
export function autoSyncSkipReason(
  source: InventorySource,
  autoSyncEnabled: boolean,
): string | null {
  if (source !== "helper") return `inventory source is "${source}"`;
  if (!autoSyncEnabled) return "automatic inventory sync is off";
  return null;
}

let _deps: InventorySyncDeps | null = null;
let _loggedSkip: string | null = null;

export function init(deps: InventorySyncDeps): void {
  _deps = deps;
  _loggedSkip = null;
}

function skipReason(): string | null {
  if (!_deps) return "inventory sync is not initialized";
  return autoSyncSkipReason(_deps.getSource(), _deps.isAutoSyncEnabled());
}

// Settings saves re-apply on every change; only log a reason once per change.
function logSkip(context: string, reason: string): void {
  if (_loggedSkip === reason) return;
  _loggedSkip = reason;
  log.info(`Automatic inventory acquisition skipped (${context}) - ${reason}`);
}

/** Start or stop background acquisition to match the source and the setting.
 *  The manual "Run helper now" action stays available either way. */
export function apply(context: string): void {
  const deps = _deps;
  const reason = skipReason();
  if (reason || !deps) {
    if (reason) logSkip(context, reason);
    deps?.runner.stopPolling();
    return;
  }
  _loggedSkip = null;
  deps.runner.startPolling(undefined, deps.onRunComplete);
}

/** EE.log saw a Warframe login; rescan unless acquisition is user-owned. */
export function onGameLogin(): void {
  const deps = _deps;
  const reason = skipReason();
  if (reason || !deps) {
    if (reason) logSkip("game login", reason);
    return;
  }
  deps.runner.runAfterGameLogin();
}

/** EE.log saw an in-game inventory sync; refresh if helper owns acquisition. */
export function onInventorySync(): void {
  const deps = _deps;
  const reason = skipReason();
  if (reason || !deps) {
    if (reason) logSkip("inventory sync", reason);
    return;
  }
  deps.runner.runAfterInventorySync?.();
}

/** Adopt a fresh game-memory inventory snapshot when helper owns acquisition. */
export function onMemoryInventory(copy: GameInventoryCopy): boolean {
  const deps = _deps;
  const reason = skipReason();
  if (reason || !deps) {
    if (reason) logSkip("mission memory read", reason);
    return false;
  }
  return deps.runner.adoptMemoryInventory?.(copy) ?? false;
}
