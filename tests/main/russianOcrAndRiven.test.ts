import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeOcrPhrase } from "../../config/shared/ocrPhrase";
import { hasQuantityPrefix, stripQuantityPrefix } from "../../config/shared/quantityPrefix";
import { normalizeForOcr } from "../../config/shared/textNormalize";
import { parseRivenStats } from "../../ipc/overlay/rivenScanText";
import { parseWineDebugstr } from "../../services/protonDebugstrMonitor";
import { cleanOnnxRowText } from "../../services/rewardOcrOnnx";
import {
  detectRelicEraFromBandText,
  detectRelicEraFromFilterLabelText,
  detectRelicEraFromTileLabelText,
  matchItemsDetailed,
  rankRewardCandidatesDetailed,
  type SortedItem,
} from "../../services/rewardScannerMatch";
import { findWeaponByLabelLine, findWeaponInText } from "../../services/rivenData";
import {
  processRivenPatterns,
  resetRivenState,
  setRivenCallbacks,
} from "../../services/rivenLogStateMachine";
import { mergeSplitLines } from "../../services/rivenOcrOnnx";

afterEach(() => {
  resetRivenState();
});

describe("Russian reward OCR normalization and matching", () => {
  it("cleans Cyrillic reward rows while keeping quantity prefixes", () => {
    expect(cleanOnnxRowText("2х Чертёж: Форма")).toBe("2X Чертёж Форма");
    expect(cleanOnnxRowText("2X Чертеж: Фopмa")).toBe("2X Чертеж Форма");
    expect(cleanOnnxRowText("Брэйтoн Прaйм: Cтвoл")).toBe("Брэйтон Прайм Ствол");
    expect(cleanOnnxRowText("BratonPrimeBarrel")).toBe("Braton Prime Barrel");
  });

  it("handles Cyrillic quantity prefixes and OCR phrase normalization", () => {
    expect(hasQuantityPrefix("2х Чертёж Форма")).toBe(true);
    expect(stripQuantityPrefix("2х Чертёж Форма")).toBe("Чертёж Форма");
    expect(normalizeOcrPhrase("Чертёж: Брэйтон Прайм")).toBe("ЧЕРТЕЖ БРЭЙТОН ПРАЙМ");
    expect(normalizeForOcr("Ф0pмa")).toBe("ФОРМА");
  });

  it("detects Russian relic eras across filter, band, and tile labels", () => {
    expect(detectRelicEraFromFilterLabelText("ВСЕ").era).toBe("omnia");
    expect(detectRelicEraFromFilterLabelText("ОМНИА").era).toBe("omnia");
    expect(detectRelicEraFromBandText("ЛИТ").era).toBe("lith");
    expect(detectRelicEraFromBandText("МЕЗО").era).toBe("meso");
    expect(detectRelicEraFromBandText("НЕО").era).toBe("neo");
    expect(detectRelicEraFromBandText("АКСИ").era).toBe("axi");
    expect(detectRelicEraFromBandText("РЕКВИЕМ").era).toBe("requiem");
    expect(detectRelicEraFromTileLabelText("РЕЛИКВИЯ АКСИ A18").era).toBe("axi");
  });

  it("matches Russian reward aliases to canonical English items without leaking _matchName", () => {
    const items: SortedItem[] = [
      { name: "2X Forma Blueprint", _matchName: "2X Чертёж: Форма" },
      { name: "Forma Blueprint", _matchName: "Чертёж: Форма" },
      { name: "Braton Prime Barrel", _matchName: "Брэйтон Прайм: Ствол" },
      { name: "Forma Blueprint" },
      { name: "2X Forma Blueprint" },
    ];

    const ranked = rankRewardCandidatesDetailed("2X Чертёж Форма", items, 3);
    expect(ranked[0]?.item?.name).toBe("2X Forma Blueprint");
    expect(ranked[0]?.item && "_matchName" in ranked[0].item).toBe(false);

    const bare = rankRewardCandidatesDetailed("Чертёж Форма", items, 3);
    expect(bare[0]?.item?.name).toBe("Forma Blueprint");

    const detailed = matchItemsDetailed("Брэйтон Прайм Ствол", 0.74, items);
    expect(detailed.items.map((item) => item.name)).toEqual(["Braton Prime Barrel"]);
    expect("_matchName" in detailed.items[0]).toBe(false);
  });
});

describe("Russian riven OCR parsing and weapon lookup", () => {
  it("merges wrapped Russian stat continuations and repairs homoglyph fragments", () => {
    const merged = mergeSplitLines([
      { text: "+117,5% к шансу", confidence: 0.94 },
      { text: "крит. ypoHa", confidence: 0.91 },
      { text: "+94,7% урона", confidence: 0.96 },
      { text: "*холодом", confidence: 0.92 },
    ]);
    expect(merged.map((line) => line.text)).toEqual([
      "+117,5% к шансу крит. уроНа",
      "+94,7% урона холодом",
    ]);
    expect(parseRivenStats(merged.map((line) => line.text).join("\n"))).toEqual([
      { name: "Critical Chance", positive: true, value: 117.5 },
      { name: "Cold", positive: true, value: 94.7 },
    ]);
  });

  it("parses Russian riven stats including missing preposition spaces and Cyrillic multipliers", () => {
    const raw = [
      "+85,1% кшансу статуса",
      "+94,7% урона *холодом",
      "+7,4с к длительности комбо",
      "+102,4% к шансу крит. атаки (x2 при тяжёлых атаках)",
      "х0,61 урона Заражённым",
    ].join("\n");

    const stats = parseRivenStats(raw);
    expect(stats).toEqual([
      { name: "Status Chance", positive: true, value: 85.1 },
      { name: "Cold", positive: true, value: 94.7 },
      { name: "Combo Duration", positive: true, value: 7.4 },
      { name: "Critical Chance", positive: true, value: 102.4 },
      { name: "Damage to Infested", positive: false, value: 0.61, multiplier: true },
    ]);
  });

  it("resolves Russian weapon names from both title text and fits-in label lines", () => {
    expect(findWeaponInText("Эолак Сати-вексимаг\n+90% мультивыстрел")).toBe("Aeolak");
    expect(findWeaponByLabelLine(["ПОДХОДИТ К", "2 Эолак"])).toEqual({
      name: "Aeolak",
      exact: true,
    });
    expect(findWeaponByLabelLine(["б Эолак"])).toEqual({
      name: "Aeolak",
      exact: true,
    });
  });
});

describe("Russian riven log state machine and Wine debugstr", () => {
  it("decodes truncated Wine ANSI OutputDebugStringA Russian riven dialogs", () => {
    const raw =
      '123.456:0123:0456:warn:seh:OutputDebugStringA "123.456 Script [Info]: Dialog.lua: Dialog::CreateOkCancel(description=\\xd0\\x92\\xd1\\x8b \\xd1\\x83\\xd0\\xb2\\xd0\\xb5\\xd1\\x80\\xd0\\xb5\\xd0\\xbd\\xd1\\x8b, \\xd1\\x87\\xd1\\x82\\xd0\\xbe \\xd1\\x85\\xd0\\xbe\\xd1\\x82\\xd0\\xb8\\xd1\\x82\\xd0\\xb5 \\xd0\\xb8\\xd0\\xb7\\xd0\\xbc\\xd0\\xb5"...';
    const parsed = parseWineDebugstr(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.truncated).toBe(true);
    expect(parsed?.text).toContain("Вы уверены, что хотите изме");
  });

  it("handles truncated Russian roll confirm and choice confirm without overwriting canonical weapon", () => {
    vi.useFakeTimers();
    try {
      const onRivenRollPending = vi.fn();
      const onRivenRollConfirmed = vi.fn();
      const onRivenChoiceConfirmed = vi.fn();

      setRivenCallbacks({
        onRivenRollPending,
        onRivenRollConfirmed,
        onRivenChoiceConfirmed,
      });

      processRivenPatterns(
        "Sys [Info]: Created /Lotus/Interface/OmegaRerollSelection.swf",
        "dbwin",
        true,
      );
      processRivenPatterns(
        "Script [Info]: Dialog.lua: Dialog::CreateOkCancel(description=Вы уверены, что хотите изме",
        "dbwin",
        true,
      );
      expect(onRivenRollPending).toHaveBeenCalledWith("", 0);

      processRivenPatterns("Script [Info]: Dialog.lua: Dialog::SendResult(4)", "dbwin", true);
      expect(onRivenRollConfirmed).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(500);
      processRivenPatterns(
        "Script [Info]: Dialog.lua: Dialog::CreateOkCancel(description=Создать выбранный мод Разлом",
        "dbwin",
        true,
      );
      processRivenPatterns("Script [Info]: Dialog.lua: Dialog::SendResult(4)", "dbwin", true);
      expect(onRivenChoiceConfirmed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
