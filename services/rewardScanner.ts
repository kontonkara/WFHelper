import fs from "node:fs";
import { withScope } from "./logger";
import { createEraOcr, createRewardOcrRunner } from "./rewardScannerOcr";
import { recognizeRewardStripOnnx, rewardOcrOnnxAvailable } from "./rewardOcrOnnx";
import { SCANNER_TUNING } from "./rewardScannerSupport";
import { detectRelicSelectionEra as detectRelicSelectionEraWithOcr } from "./rewardScannerEra";
import {
  resetFrameDedup,
  runRewardScanPipeline,
  type PreCaptureResult,
  type RewardScanSettings,
} from "./rewardScannerPipeline";
import type { SortedItem } from "./rewardScannerMatch";
import type { RewardReader } from "./rewardScannerSlotScan";
import { readPepDict, readPepExport } from "./bundledGameData";
import { REFERENCE_WARFRAME_UI_SCALE } from "../config/runtime/overlaySettings";

export { captureSourceMeta } from "./screenCapture";
export { resetFrameDedup };

const log = withScope("rewardScanner");

const REWARD_SCAN_SETTINGS: RewardScanSettings = Object.freeze({
  cropPreset: "balanced",
  ocrPasses: 2,
  matchThreshold: 0.74,
  ocrTimeoutMs: 15_000,
});

const { runOCR, runOCRBuffer, runOCRStructuredBuffer } = createRewardOcrRunner({
  log,
  getRequestedEngine: () => "windows",
  ocrScriptPath: SCANNER_TUNING.paths.ocrScript,
  engineWindows: "windows",
});

let _enToRuRewardMap: Map<string, string> | null = null;

const RU_REWARD_PARTS: ReadonlyArray<readonly [string, readonly string[], boolean]> = [
  ["chassis blueprint", ["Каркас"], true],
  ["neuroptics blueprint", ["Нейрооптика"], true],
  ["systems blueprint", ["Система"], true],
  ["harness blueprint", ["Упряжь"], true],
  ["wings blueprint", ["Крылья"], true],
  ["collar blueprint", ["Ошейник"], true],
  ["collar band", ["Лента ошейника"], false],
  ["collar buckle", ["Пряжка ошейника"], false],
  ["upper limb", ["Верхнее плечо"], false],
  ["lower limb", ["Нижнее плечо"], false],
  ["chassis", ["Каркас"], false],
  ["neuroptics", ["Нейрооптика"], false],
  ["systems", ["Система"], false],
  ["harness", ["Упряжь"], false],
  ["wings", ["Крылья"], false],
  ["cerebrum", ["Мозг"], false],
  ["carapace", ["Панцирь"], false],
  ["barrel", ["Ствол"], false],
  ["receiver", ["Приёмник"], false],
  ["stock", ["Приклад"], false],
  ["blade", ["Клинок", "Лезвие"], false],
  ["blades", ["Клинки", "Лезвия"], false],
  ["handle", ["Рукоять"], false],
  ["hilt", ["Рукоять"], false],
  ["gauntlet", ["Перчатка"], false],
  ["grip", ["Рукоять"], false],
  ["string", ["Тетива"], false],
  ["link", ["Связь"], false],
  ["pouch", ["Кисет"], false],
  ["stars", ["Звёзды"], false],
  ["head", ["Навершие"], false],
  ["ornament", ["Орнамент"], false],
  ["guard", ["Гарда"], false],
  ["disc", ["Диск"], false],
  ["chain", ["Цепь"], false],
  ["boot", ["Ботинок"], false],
  ["buckle", ["Пряжка"], false],
  ["band", ["Лента"], false],
  ["subcortex", ["Субкортекс"], false],
  ["collar", ["Ошейник"], false],
];

const PEP_REWARD_EXPORTS = [
  "ExportWeapons",
  "ExportWarframes",
  "ExportSentinels",
  "ExportResources",
  "ExportCustoms",
  "ExportUpgrades",
  "ExportGear",
] as const;

function getEnToRuRewardMap(): Map<string, string> {
  if (_enToRuRewardMap) return _enToRuRewardMap;
  const map = new Map<string, string>();
  try {
    const en = readPepDict("en") || {};
    const ru = readPepDict("ru") || {};
    for (const expName of PEP_REWARD_EXPORTS) {
      const exp = (readPepExport(expName) || {}) as Record<string, { name?: unknown }>;
      for (const obj of Object.values(exp)) {
        const tag = obj?.name;
        if (typeof tag === "string" && tag.startsWith("/") && en[tag] && ru[tag]) {
          const key = String(en[tag]).trim().toLowerCase();
          if (!map.has(key)) map.set(key, String(ru[tag]).trim());
        }
      }
    }
    for (const [tag, ev] of Object.entries(en)) {
      if (!ev || !ru[tag]) continue;
      const enStr = String(ev).trim();
      const ruStr = String(ru[tag]).trim();
      const key = enStr.toLowerCase();
      if (!map.has(key)) map.set(key, ruStr);
      const primeMatch =
        /^(.+? Prime) (?:Harness|Chassis|Systems|Neuroptics|Wings|Barrel|Receiver|Stock|Blade|Handle)$/i.exec(
          enStr,
        );
      if (primeMatch && ruStr.includes(":")) {
        const parentKey = primeMatch[1].toLowerCase();
        if (!map.has(parentKey)) map.set(parentKey, ruStr.split(":")[0].trim());
      }
    }
  } catch (err) {
    log.warn("[RewardScanner] Failed to build Russian alias map:", String(err));
  }
  _enToRuRewardMap = map;
  return map;
}

function resolveRussianParent(parentEn: string, enToRu: Map<string, string>): string | null {
  const direct = enToRu.get(parentEn.toLowerCase());
  if (direct) return direct;
  if (/ Prime$/i.test(parentEn)) {
    const base = parentEn.replace(/ Prime$/i, "");
    const baseRu = enToRu.get(base.toLowerCase());
    if (baseRu) return `${baseRu} Прайм`;
  }
  return null;
}

function resolveRussianRewardNames(englishName: string, enToRu: Map<string, string>): string[] {
  let prefix = "";
  let base = String(englishName || "").trim();
  const qtyMatch = /^(\d+X)\s+(.+)$/i.exec(base);
  if (qtyMatch) {
    prefix = qtyMatch[1].toUpperCase() + " ";
    base = qtyMatch[2];
  }
  const direct = enToRu.get(base.toLowerCase());
  if (direct) return [prefix + direct];
  if (/ Blueprint$/i.test(base)) {
    const inner = base.replace(/ Blueprint$/i, "");
    const innerRu = resolveRussianParent(inner, enToRu);
    if (innerRu) return [prefix + "Чертёж: " + innerRu];
  }
  const baseLc = base.toLowerCase();
  for (const [partEn, partRus, isBp] of RU_REWARD_PARTS) {
    if (!baseLc.endsWith(" " + partEn)) continue;
    const parentEn = base.slice(0, -(partEn.length + 1));
    const parentRu = resolveRussianParent(parentEn, enToRu);
    if (parentRu) {
      return partRus.map(
        (partRu) => prefix + (isBp ? `Чертёж: ${parentRu}: ${partRu}` : `${parentRu}: ${partRu}`),
      );
    }
  }
  return [];
}

let relicItems: SortedItem[] = [];
let sortedItems: SortedItem[] = [];

export function setRelicItems(items: SortedItem[]): void {
  relicItems = Array.isArray(items) ? items : [];
  const enToRu = getEnToRuRewardMap();
  const expanded: SortedItem[] = [...relicItems];
  let ruAliasCount = 0;
  for (const item of relicItems) {
    if (!item?.name) continue;
    for (const ruName of resolveRussianRewardNames(item.name, enToRu)) {
      if (ruName.toLowerCase() === item.name.toLowerCase()) continue;
      expanded.push({ ...item, _matchName: ruName });
      ruAliasCount += 1;
    }
  }
  sortedItems = expanded.sort(
    (a, b) => (b._matchName || b.name).length - (a._matchName || a.name).length,
  );
  log.info(
    `[RewardScanner] Item list updated: ${relicItems.length} items (+${ruAliasCount} ru aliases)`,
  );
}

const eraOcr = createEraOcr({
  runOCR,
  runOCRBuffer,
  recognizeStrip: recognizeRewardStripOnnx,
  stripAvailable: rewardOcrOnnxAvailable,
  readFile: (imagePath) => fs.readFileSync(imagePath),
});

export function detectRelicSelectionEra(
  options: { timeoutMs?: number; preferredDisplayId?: string | null; labelOnly?: boolean } = {},
): ReturnType<typeof detectRelicSelectionEraWithOcr> {
  return detectRelicSelectionEraWithOcr(options, eraOcr, REWARD_SCAN_SETTINGS);
}

export async function scanRewardsDetailed(
  preCapture?: PreCaptureResult | null,
  scanOptions?: { reader?: RewardReader; warframeUiScale?: number },
): Promise<{
  items: SortedItem[];
  meta: Record<string, unknown>;
} | null> {
  if (sortedItems.length === 0) {
    log.warn("[RewardScanner] No relic items loaded - call setRelicItems() first");
    return null;
  }

  return runRewardScanPipeline({
    preCapture,
    sortedItems,
    settings: {
      ...REWARD_SCAN_SETTINGS,
      warframeUiScale: scanOptions?.warframeUiScale ?? REFERENCE_WARFRAME_UI_SCALE,
    },
    runOCRStructuredBuffer,
    // Windows OCR does not exist off-Windows; pin the cross-platform onnx reader.
    reader: process.platform === "win32" ? scanOptions?.reader : "onnx",
  });
}
