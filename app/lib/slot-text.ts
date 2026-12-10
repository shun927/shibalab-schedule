import { DateTime } from "luxon";
import { dateKey, formatDate, localDate, weekdays, zone } from "./schedule";
import type { CalendarEvent, SlotConditions } from "./schedule";

export type ParsedSlotConditions = Partial<SlotConditions>;

export type SlotTextParseResult = {
  conditions: ParsedSlotConditions;
  filled: (keyof SlotConditions)[];
  unclear: string[];
  needsAi: boolean;
  summary: string;
  source: "rule" | "ai";
};

export const namedTimePresets: ReadonlyArray<{
  names: readonly string[];
  label: string;
  from: string;
  to: string;
}> = [
  { names: ["午前中", "午前"], label: "午前", from: "10:00", to: "12:00" },
  { names: ["午後"], label: "午後", from: "13:00", to: "16:00" },
  { names: ["夕方", "夕刻"], label: "夕方", from: "18:00", to: "21:00" },
  { names: ["終日", "一日中", "1日中"], label: "終日", from: "10:00", to: "18:00" },
  { names: ["朝"], label: "朝", from: "09:00", to: "12:00" },
  { names: ["昼", "お昼"], label: "昼", from: "12:00", to: "15:00" },
  { names: ["夜", "夜間"], label: "夜", from: "19:00", to: "22:00" },
];

const weekdayIndex: Record<string, number> = {
  月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6, 日: 7,
};

function toHalfWidth(value: string) {
  return value.normalize("NFKC").replace(/[～〜−–—―]/g, "〜").trim();
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function minutesBetween(from: string, to: string) {
  const [fh, fm] = from.split(":").map(Number);
  const [th, tm] = to.split(":").map(Number);
  return (th * 60 + tm) - (fh * 60 + fm);
}

function formatTime(hours: number, minutes = 0) {
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

function resolveCalendarDay(year: number | null, month: number, day: number, anchor: DateTime) {
  const baseYear = year ?? anchor.year;
  let candidate = DateTime.fromObject({ year: baseYear, month, day }, { zone });
  if (!candidate.isValid) return null;
  if (year === null && candidate < anchor.startOf("day").minus({ days: 7 })) {
    const nextYear = DateTime.fromObject({ year: baseYear + 1, month, day }, { zone });
    if (nextYear.isValid) candidate = nextYear;
  }
  return candidate;
}

function parseClockToken(rawHours: string, rawMinutes?: string, meridiem?: string) {
  let hours = Number(rawHours);
  const minutes = rawMinutes ? Number(rawMinutes) : 0;
  if (meridiem === "午後" && hours >= 1 && hours <= 11) hours += 12;
  if (meridiem === "午前" && hours === 12) hours = 0;
  return formatTime(hours, minutes);
}

export function dateAnchorsForAi(nowMs = Date.now()) {
  const now = DateTime.fromMillis(nowMs, { zone });
  const today = now.startOf("day");
  const thisWeekEnd = today.endOf("week");
  const nextWeekStart = today.startOf("week").plus({ weeks: 1 });
  const nextWeekEnd = nextWeekStart.plus({ days: 6 });
  const weekAfterStart = nextWeekStart.plus({ weeks: 1 });
  const weekAfterEnd = weekAfterStart.plus({ days: 6 });
  const thisMonthEnd = today.endOf("month");
  const nextMonthStart = today.plus({ months: 1 }).startOf("month");
  const nextMonthEnd = nextMonthStart.endOf("month");
  return [
    `基準日時: ${now.toFormat("yyyy-LL-dd")} (${weekdays[now.weekday - 1]}) ${now.toFormat("HH:mm")} JST`,
    `今週: ${dateKey(today)}..${dateKey(thisWeekEnd)}`,
    `来週: ${dateKey(nextWeekStart)}..${dateKey(nextWeekEnd)}`,
    `再来週: ${dateKey(weekAfterStart)}..${dateKey(weekAfterEnd)}`,
    `今月残り: ${dateKey(today)}..${dateKey(thisMonthEnd)}`,
    `来月: ${dateKey(nextMonthStart)}..${dateKey(nextMonthEnd)}`,
  ].join("\n");
}

export function formatConditionSummary(conditions: ParsedSlotConditions) {
  const parts: string[] = [];
  if (conditions.first && conditions.last) {
    parts.push(conditions.first === conditions.last
      ? formatDate(conditions.first)
      : `${formatDate(conditions.first)}〜${formatDate(conditions.last)}`);
  } else if (conditions.first) {
    parts.push(`${formatDate(conditions.first)}以降`);
  }
  if (conditions.weekdays?.length) {
    const sorted = [...conditions.weekdays].sort((a, b) => a - b);
    const sig = sorted.join(",");
    if (sig === "1,2,3,4,5") parts.push("平日");
    else if (sig === "6,7") parts.push("土日");
    else parts.push(sorted.map(day => weekdays[day - 1]).join("・"));
  }
  if (conditions.from && conditions.to) {
    const preset = namedTimePresets.find(item => item.from === conditions.from && item.to === conditions.to);
    parts.push(preset ? `${conditions.from}〜${conditions.to}（${preset.label}）` : `${conditions.from}〜${conditions.to}`);
  }
  if (conditions.duration) {
    const hours = conditions.duration / 60;
    const durationText = conditions.duration % 60 === 0
      ? `${hours}時間`
      : conditions.duration > 60 && conditions.duration % 30 === 0
        ? `${hours}時間`
        : `${conditions.duration}分`;
    parts.push(durationText);
  }
  if (conditions.step && conditions.duration && conditions.step !== conditions.duration) {
    parts.push(`${conditions.step}分刻み`);
  }
  if (conditions.excluded?.length) {
    parts.push(`${conditions.excluded.length}日除外`);
  }
  if (conditions.limit) {
    parts.push(`最大${conditions.limit}件`);
  }
  return parts.join("・");
}

export function parseSlotTextRule(rawText: string, nowMs = Date.now(), activeEvent?: CalendarEvent): SlotTextParseResult {
  const text = toHalfWidth(rawText);
  const now = DateTime.fromMillis(nowMs, { zone });
  const today = now.startOf("day");
  const conditions: ParsedSlotConditions = {};
  const filled = new Set<keyof SlotConditions>();
  const unclear: string[] = [];

  if (!text) {
    return { conditions, filled: [], unclear: ["条件を入力してください。"], needsAi: false, summary: "", source: "rule" };
  }

  // 1. Excluded dates ("12/22除く", "20日以外")
  const excludedDates: string[] = [];
  let working = text.replace(
    /(?:(\d{4})[年/.-])?(\d{1,2})[月/.-](\d{1,2})日?(?:と(?:(\d{1,2})[月/.-])?(\d{1,2})日?)?\s*(?:を)?(?:除く|除外|以外|抜き)/g,
    (_, y, m1, d1, m2, d2) => {
      const firstEx = resolveCalendarDay(y ? Number(y) : null, Number(m1), Number(d1), today);
      if (firstEx) excludedDates.push(dateKey(firstEx));
      if (d2) {
        const secondEx = resolveCalendarDay(y ? Number(y) : null, m2 ? Number(m2) : Number(m1), Number(d2), firstEx ?? today);
        if (secondEx) excludedDates.push(dateKey(secondEx));
      }
      return " ";
    },
  );
  if (excludedDates.length) {
    conditions.excluded = [...new Set(excludedDates)].sort();
    filled.add("excluded");
  }

  // 2. Date range extraction
  let rangeMatched = false;

  // 2a. Explicit range: 2026/12/14〜2026/12/18, 12/14〜18, 12月14日から12月18日
  const explicitRange = /(?:(\d{4})[年/.-])?(\d{1,2})[月/.-](\d{1,2})日?(?:\s*\([月火水木金土日]\))?\s*(?:〜|から|-|to)\s*(?:(\d{4})[年/.-])?(?:(\d{1,2})[月/.-])?(\d{1,2})日?(?:\s*\([月火水木金土日]\))?/.exec(working);
  if (explicitRange) {
    const [, y1, m1, d1, y2, m2, d2] = explicitRange;
    const start = resolveCalendarDay(y1 ? Number(y1) : null, Number(m1), Number(d1), today);
    if (start) {
      const endMonth = m2 ? Number(m2) : Number(m1);
      let end = resolveCalendarDay(y2 ? Number(y2) : y1 ? Number(y1) : null, endMonth, Number(d2), start);
      if (end && end < start && !y2) {
        const rolled = DateTime.fromObject({ year: start.year + 1, month: endMonth, day: Number(d2) }, { zone });
        if (rolled.isValid) end = rolled;
      }
      if (end && end >= start) {
        conditions.first = dateKey(start);
        conditions.last = dateKey(end);
        filled.add("first");
        filled.add("last");
        rangeMatched = true;
        working = working.replace(explicitRange[0], " ");
      }
    }
  }

  // 2b. Relative period expressions
  if (!rangeMatched) {
    const weekStart = today.startOf("week");
    if (/再来週/.test(working)) {
      const start = weekStart.plus({ weeks: 2 });
      conditions.first = dateKey(start);
      conditions.last = dateKey(start.plus({ days: 6 }));
      rangeMatched = true;
    } else if (/来週末/.test(working)) {
      const start = weekStart.plus({ weeks: 1, days: 5 });
      conditions.first = dateKey(start);
      conditions.last = dateKey(start.plus({ days: 1 }));
      conditions.weekdays = [6, 7];
      filled.add("weekdays");
      rangeMatched = true;
    } else if (/今週末/.test(working)) {
      const sat = weekStart.plus({ days: 5 });
      const sun = weekStart.plus({ days: 6 });
      const start = sat < today ? today : sat;
      if (start <= sun) {
        conditions.first = dateKey(start);
        conditions.last = dateKey(sun);
        conditions.weekdays = [6, 7];
        filled.add("weekdays");
        rangeMatched = true;
      }
    } else if (/来週/.test(working)) {
      const start = weekStart.plus({ weeks: 1 });
      conditions.first = dateKey(start);
      conditions.last = dateKey(start.plus({ days: 6 }));
      rangeMatched = true;
    } else if (/今週/.test(working)) {
      conditions.first = dateKey(today);
      conditions.last = dateKey(weekStart.plus({ days: 6 }));
      rangeMatched = true;
    } else if (/来月/.test(working)) {
      const start = today.plus({ months: 1 }).startOf("month");
      conditions.first = dateKey(start);
      conditions.last = dateKey(start.endOf("month"));
      rangeMatched = true;
    } else if (/今月/.test(working)) {
      conditions.first = dateKey(today);
      conditions.last = dateKey(today.endOf("month"));
      rangeMatched = true;
    } else if (/明後日|あさって/.test(working)) {
      const target = today.plus({ days: 2 });
      conditions.first = dateKey(target);
      conditions.last = dateKey(target);
      rangeMatched = true;
    } else if (/明日|あした/.test(working)) {
      const target = today.plus({ days: 1 });
      conditions.first = dateKey(target);
      conditions.last = dateKey(target);
      rangeMatched = true;
    } else if (/今日|本日/.test(working)) {
      conditions.first = dateKey(today);
      conditions.last = dateKey(today);
      rangeMatched = true;
    } else {
      // Explicit single date: 12/20, 2026年12月20日
      const single = /(?:(\d{4})[年/.-])?(\d{1,2})[月/.-](\d{1,2})日?/.exec(working);
      if (single) {
        const target = resolveCalendarDay(single[1] ? Number(single[1]) : null, Number(single[2]), Number(single[3]), today);
        if (target) {
          conditions.first = dateKey(target);
          conditions.last = dateKey(target);
          rangeMatched = true;
          working = working.replace(single[0], " ");
        }
      } else if (/会期中|会期内/.test(working) && activeEvent) {
        const eventLast = dateKey(localDate(activeEvent.ends_before).minus({ days: 1 }));
        conditions.first = activeEvent.starts_on < dateKey(today) ? dateKey(today) : activeEvent.starts_on;
        conditions.last = eventLast;
        rangeMatched = true;
      }
    }
    if (rangeMatched) {
      filled.add("first");
      filled.add("last");
    }
  }

  // 3. Weekdays
  if (!conditions.weekdays) {
    if (/平日/.test(working)) {
      conditions.weekdays = [1, 2, 3, 4, 5];
      filled.add("weekdays");
    } else if (/土日|週末/.test(working)) {
      conditions.weekdays = [6, 7];
      filled.add("weekdays");
    } else if (/毎日|全日/.test(working)) {
      conditions.weekdays = [];
      filled.add("weekdays");
    } else {
      const foundDays = new Set<number>();
      for (const match of working.matchAll(/([月火水木金土日])(?:曜日|曜)/g)) {
        foundDays.add(weekdayIndex[match[1]]);
      }
      const listMatch = /([月火水木金土日](?:[・,、/と][月火水木金土日])+)/.exec(working);
      if (listMatch) {
        for (const ch of listMatch[1]) {
          if (ch in weekdayIndex) foundDays.add(weekdayIndex[ch]);
        }
      }
      if (foundDays.size) {
        conditions.weekdays = [...foundDays].sort((a, b) => a - b);
        filled.add("weekdays");
      }
    }
  }

  // Narrow relative week to a specific single weekday if only one day is mentioned (e.g. "来週の水曜")
  if (conditions.first && conditions.last && conditions.weekdays?.length === 1 && /来週|今週|再来週/.test(text)) {
    const targetDay = conditions.weekdays[0];
    let cursor = localDate(conditions.first);
    const end = localDate(conditions.last);
    while (cursor <= end) {
      if (cursor.weekday === targetDay) {
        conditions.first = dateKey(cursor);
        conditions.last = dateKey(cursor);
        break;
      }
      cursor = cursor.plus({ days: 1 });
    }
  }

  // 4. Step & duration (extract step first so "30分刻みで1時間" resolves both cleanly)
  const stepMatch = /(\d+)\s*(時間|分)\s*刻み/.exec(working);
  if (stepMatch) {
    const mins = stepMatch[2] === "時間" ? Number(stepMatch[1]) * 60 : Number(stepMatch[1]);
    if (mins >= 5 && mins <= 1440) {
      conditions.step = mins;
      filled.add("step");
    }
    working = working.replace(stepMatch[0], " ");
  }

  const durationMatch = /(\d+(?:\.\d+)?)\s*(時間|h|H|分)(半)?\s*(?:ずつ|ごと|枠|間)?/.exec(working);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    const unit = durationMatch[2];
    const hasHalf = Boolean(durationMatch[3]);
    const mins = unit === "分" ? Math.round(amount) : Math.round(amount * 60) + (hasHalf ? 30 : 0);
    if (mins >= 15 && mins <= 1440) {
      conditions.duration = mins;
      filled.add("duration");
    }
  }

  // 5. Limit
  const limitMatch = /(?:最大|上限)?\s*(\d{1,2})\s*(?:件|候補)/.exec(working);
  if (limitMatch) {
    const lim = Number(limitMatch[1]);
    if (lim >= 1 && lim <= 30) {
      conditions.limit = lim;
      filled.add("limit");
    }
  }

  // 6. Time range
  const explicitTimeRange = /(午前|午後)?\s*(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分|半)?)\s*(?:〜|から|-|to)\s*(午前|午後)?\s*(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分|半)?)/.exec(working);
  if (explicitTimeRange) {
    const [, m1, h1, colMin1, jpMin1, m2, h2, colMin2, jpMin2] = explicitTimeRange;
    const min1 = explicitTimeRange[0].includes("半") && !colMin1 && !jpMin1 && /^\D*\d{1,2}時半/.test(explicitTimeRange[0]) ? "30" : (colMin1 ?? jpMin1);
    const secondHalf = explicitTimeRange[0].split(/〜|から|-|to/)[1] ?? "";
    const min2 = secondHalf.includes("半") && !colMin2 && !jpMin2 ? "30" : (colMin2 ?? jpMin2);
    const from = parseClockToken(h1, min1, m1);
    const to = parseClockToken(h2, min2, m2 ?? m1);
    if (from && to && from < to) {
      conditions.from = from;
      conditions.to = to;
      filled.add("from");
      filled.add("to");
    }
  } else {
    const startOnly = /(午前|午後)?\s*(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分|半)?)\s*(?:から|以降|〜)/.exec(working);
    if (startOnly) {
      const [, mer, h, colMin, jpMin] = startOnly;
      const min = startOnly[0].includes("半") && !colMin && !jpMin ? "30" : (colMin ?? jpMin);
      const from = parseClockToken(h, min, mer);
      if (from) {
        conditions.from = from;
        const [fh, fm] = from.split(":").map(Number);
        const span = conditions.duration ?? 180;
        const endTotal = Math.min(23 * 60 + 59, fh * 60 + fm + span);
        conditions.to = formatTime(Math.floor(endTotal / 60), endTotal % 60) ?? "21:00";
        if (conditions.from < conditions.to) {
          filled.add("from");
          filled.add("to");
        }
      }
    } else {
      for (const preset of namedTimePresets) {
        if (preset.names.some(name => working.includes(name))) {
          conditions.from = preset.from;
          conditions.to = preset.to;
          filled.add("from");
          filled.add("to");
          break;
        }
      }
    }
  }

  // Use event opening hours if user didn't specify time and event has hours
  if (!conditions.from && !conditions.to && activeEvent?.opens_at && activeEvent.closes_at) {
    conditions.from = activeEvent.opens_at.slice(0, 5);
    conditions.to = activeEvent.closes_at.slice(0, 5);
    filled.add("from");
    filled.add("to");
  }

  // Derive sensible duration & step if time window is set
  if (conditions.from && conditions.to && !conditions.duration) {
    const span = minutesBetween(conditions.from, conditions.to);
    if (span >= 15 && span <= 240) {
      conditions.duration = span;
      filled.add("duration");
    } else if (span > 240) {
      conditions.duration = 120;
      filled.add("duration");
    }
  }
  if (conditions.duration && !conditions.step) {
    conditions.step = conditions.duration;
  }

  // Validate date span <= 90 days
  if (conditions.first && conditions.last) {
    const spanDays = localDate(conditions.last).diff(localDate(conditions.first), "days").days;
    if (spanDays < 0 || spanDays > 89) {
      unclear.push("期間は90日以内で確認してください。");
    }
  }

  // Detect missing core fields or ambiguous phrasing
  if (!conditions.first || !conditions.last) {
    unclear.push("期間（開始日・最終日）が読み取れませんでした。");
  }
  if (!conditions.from || !conditions.to) {
    unclear.push("時間帯（開始・終了時刻）が読み取れませんでした。");
  }
  if (/どこか|いつか|都合|あたり|頃|くらい|前後に/.test(text) && !explicitRange) {
    unclear.push("曖昧な表現が含まれています。反映された条件を確認してください。");
  }

  const needsAi = !conditions.first || !conditions.last || !conditions.from || !conditions.to || unclear.length > 0;
  return {
    conditions,
    filled: [...filled],
    unclear,
    needsAi,
    summary: formatConditionSummary(conditions),
    source: "rule",
  };
}
