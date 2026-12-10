import { describe, expect, it } from "vitest";
import { dateAnchorsForAi, formatConditionSummary, parseSlotTextRule } from "../../app/lib/slot-text";
import type { CalendarEvent } from "../../app/lib/schedule";

// 2026-12-10 17:00:00 JST (Thursday)
const anchorJst = Date.parse("2026-12-10T08:00:00Z");

const museumEvent: CalendarEvent = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "冬の企画展",
  kind: "exhibition",
  venue: "東京都現代美術館",
  starts_on: "2026-12-12",
  ends_before: "2026-12-26",
  deadline: null,
  price: "",
  hours: "",
  closed_days: "",
  opens_at: "10:00",
  closes_at: "18:00",
  closed_weekdays: [1],
  reservation: "",
  source_url: "",
  interested: false,
  can_manage: true,
};

describe("parseSlotTextRule", () => {
  it("parses relative week, weekdays, preset time, and duration deterministically", () => {
    const result = parseSlotTextRule("来週の平日夕方に2時間ずつ", anchorJst);
    expect(result.needsAi).toBe(false);
    expect(result.unclear).toEqual([]);
    expect(result.conditions).toMatchObject({
      first: "2026-12-14",
      last: "2026-12-20",
      weekdays: [1, 2, 3, 4, 5],
      from: "18:00",
      to: "21:00",
      duration: 120,
      step: 120,
    });
    expect(result.summary).toContain("12月14日 (月)〜12月20日 (日)");
    expect(result.summary).toContain("平日");
    expect(result.summary).toContain("18:00〜21:00（夕方）");
    expect(result.summary).toContain("2時間");
  });

  it("handles year rollover and excluded dates", () => {
    const result = parseSlotTextRule("12/28〜1/5の午後、12/31除く、30分刻みで1時間", anchorJst);
    expect(result.needsAi).toBe(false);
    expect(result.conditions).toMatchObject({
      first: "2026-12-28",
      last: "2027-01-05",
      from: "13:00",
      to: "16:00",
      duration: 60,
      step: 30,
      excluded: ["2026-12-31"],
    });
  });

  it("narrows a relative week with a single weekday to that exact day", () => {
    const result = parseSlotTextRule("来週の水曜 19時〜21時", anchorJst);
    expect(result.needsAi).toBe(false);
    expect(result.conditions).toMatchObject({
      first: "2026-12-16",
      last: "2026-12-16",
      weekdays: [3],
      from: "19:00",
      to: "21:00",
      duration: 120,
    });
  });

  it("handles JST date boundary cleanly regardless of host timezone", () => {
    // 2026-12-10 15:30 UTC == 2026-12-11 00:30 JST (Friday)
    const afterMidnightJst = Date.parse("2026-12-10T15:30:00Z");
    const result = parseSlotTextRule("明日の午前", afterMidnightJst);
    expect(result.needsAi).toBe(false);
    expect(result.conditions.first).toBe("2026-12-12");
    expect(result.conditions.last).toBe("2026-12-12");
    expect(result.conditions.from).toBe("10:00");
    expect(result.conditions.to).toBe("12:00");
  });

  it("uses active event window and opening hours when requested", () => {
    const result = parseSlotTextRule("会期中の土日", anchorJst, museumEvent);
    expect(result.needsAi).toBe(false);
    expect(result.conditions).toMatchObject({
      first: "2026-12-12",
      last: "2026-12-25",
      weekdays: [6, 7],
      from: "10:00",
      to: "18:00",
      duration: 120,
    });
  });

  it("flags ambiguous phrases so the user or AI can clarify", () => {
    const result = parseSlotTextRule("来月どこか", anchorJst);
    expect(result.needsAi).toBe(true);
    expect(result.conditions.first).toBe("2027-01-01");
    expect(result.conditions.last).toBe("2027-01-31");
    expect(result.unclear.length).toBeGreaterThan(0);
  });

  it("builds deterministic JST anchors and summaries", () => {
    const anchors = dateAnchorsForAi(anchorJst);
    expect(anchors).toContain("2026-12-10 (木)");
    expect(anchors).toContain("来週: 2026-12-14..2026-12-20");
    expect(formatConditionSummary({ first: "2026-12-14", last: "2026-12-18", weekdays: [1, 2, 3, 4, 5], from: "18:00", to: "21:00", duration: 120 }))
      .toContain("18:00〜21:00（夕方）");
  });
});
