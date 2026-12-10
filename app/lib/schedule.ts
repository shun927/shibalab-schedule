import { DateTime } from "luxon";

export const zone = "Asia/Tokyo";
export const choices = [
  { value: "yes", label: "参加可" },
  { value: "maybe", label: "未定" },
  { value: "no", label: "参加不可" },
] as const;

export type Answer = typeof choices[number]["value"];
export type Votes = Record<string, Answer>;
export type SlotInput = { starts_at: string; ends_at: string };
export type Slot = SlotInput & { id: string };
export type CalendarEvent = {
  id: string; title: string; kind: "exhibition" | "other"; venue: string;
  starts_on: string; ends_before: string; deadline: string | null;
  price: string; hours: string; closed_days: string; opens_at: string | null; closes_at: string | null;
  closed_weekdays: number[]; reservation: string; source_url: string;
  interested: boolean; can_manage: boolean;
  /** Active members who marked the event as interesting. Omitted by callers that do not load it. */
  interest_count?: number;
};
export type Poll = {
  id: string; title: string; description: string; deadline: string; event_id: string | null;
  state: "draft" | "open" | "closed" | "finalized" | "cancelled"; version: number; slots: Slot[];
};
export type PollDetail = Omit<Poll, "slots"> & {
  can_manage: boolean; my_votes: Votes; has_share: boolean; activity_id: string | null;
  member_total: number; member_answered: number; guest_count: number;
  guest_respondents: { id: string; name: string }[];
  availability_checked?: number;
  slots: (Slot & {
    yes: number; maybe: number; no: number; unanswered: number;
    free_count?: number; checked_count?: number; my_busy?: boolean;
  })[];
};
export type GuestPoll = {
  title: string; description: string; deadline: string; accepting: boolean;
  name: string | null; votes: Votes; slots: Slot[];
};
export type Activity = Slot & {
  id: string; poll_id: string; event_id: string | null; title: string; venue: string;
  cancelled_at: string | null; updated_at: string; version: number; can_manage: boolean;
  attendance: "going" | "not_going" | null;
  /** Active members with their attendance. Omitted by callers that do not load it. */
  attendees?: ActivityAttendee[];
  /** Current user's Google Calendar auto-sync state. Omitted by callers that do not load it. */
  my_sync_status?: "pending" | "synced" | "failed" | "needs_reauth" | null;
  my_auto_sync?: boolean;
};
export type ActivityAttendee = { user_id: string; display_name: string; attendance: "going" | "not_going" | null };

export const weekdays = ["月", "火", "水", "木", "金", "土", "日"];

export function localDate(value: string) {
  return DateTime.fromISO(value, { zone, locale: "ja-JP" });
}

export function instant(value: string) {
  return DateTime.fromISO(value, { zone, locale: "ja-JP" });
}

export function dateKey(date: DateTime) { return date.toISODate() ?? ""; }
export function timeInput(value: string) { return instant(value).toFormat("yyyy-LL-dd'T'HH:mm"); }
export function formatDate(value: string) { return localDate(value).toFormat("M月d日 (ccc)"); }
export function formatInstant(value: string) { return instant(value).toFormat("M月d日 (ccc) HH:mm"); }
export function formatTime(value: string) { return instant(value).toFormat("HH:mm"); }

export function normalizeTimeInput(value: string) {
  const entered = value.normalize("NFKC").trim();
  const parts = /^(\d{1,2})(?::?(\d{2}))?$/.exec(entered);
  if (!parts) return null;
  const [, hours, minutes = "00"] = parts;
  if (Number(hours) > 23 || Number(minutes) > 59) return null;
  return `${hours.padStart(2, "0")}:${minutes}`;
}

export function formatSlot(slot: SlotInput) {
  const start = instant(slot.starts_at);
  const end = instant(slot.ends_at);
  return `${formatInstant(slot.starts_at)}〜${start.hasSame(end, "day") ? formatTime(slot.ends_at) : formatInstant(slot.ends_at)}`;
}

export function localInputToUtc(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  return localDate(value).toUTC().toISO();
}

export function eventWindowText(event: CalendarEvent) {
  const lastDay = dateKey(localDate(event.ends_before).minus({ days: 1 }));
  return event.starts_on === lastDay ? formatDate(lastDay) : `${formatDate(event.starts_on)}〜${formatDate(lastDay)}`;
}

export type SlotConditions = {
  first: string; last: string; from: string; to: string; duration: number;
  step: number; weekdays: number[]; excluded: string[]; limit: number;
};

export function generateSlots(input: SlotConditions, event?: CalendarEvent, notBefore?: string): SlotInput[] {
  const first = localDate(input.first);
  const last = localDate(input.last);
  const range = last.diff(first, "days").days;
  const validCount = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max;
  const hours = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!first.isValid || !last.isValid || range < 0 || range > 89 || !validCount(input.duration, 1440)
    || !validCount(input.step, 1440) || !validCount(input.limit, 30) || !hours.test(input.from) || !hours.test(input.to)
    || input.from >= input.to) return [];

  const slots: SlotInput[] = [];
  const parsedEarliest = notBefore ? instant(notBefore) : null;
  const earliest = parsedEarliest?.isValid ? parsedEarliest : null;
  const excluded = new Set(input.excluded);
  const stepMs = input.step * 60_000;
  let startDay = first;
  if (earliest) {
    const earliestDay = earliest.startOf("day");
    if (earliestDay > startDay) startDay = earliestDay;
  }
  if (event) {
    const eventStart = localDate(event.starts_on);
    if (eventStart.isValid && eventStart > startDay) startDay = eventStart;
  }
  let endDay = last;
  if (event) {
    const eventLast = localDate(event.ends_before).minus({ days: 1 });
    if (eventLast.isValid && eventLast < endDay) endDay = eventLast;
  }
  if (startDay > endDay) return [];

  for (let day = startDay; day <= endDay && slots.length < input.limit; day = day.plus({ days: 1 })) {
    const dayKey = dateKey(day);
    if (excluded.has(dayKey) || (input.weekdays.length && !input.weekdays.includes(day.weekday))) continue;
    if (event && event.closed_weekdays.includes(day.weekday)) continue;
    const opens = event?.opens_at?.slice(0, 5);
    const closes = event?.closes_at?.slice(0, 5);
    const dayStart = localDate(`${dayKey}T${input.from}`);
    const earliestOpen = localDate(`${dayKey}T${opens ?? input.from}`);
    const until = localDate(`${dayKey}T${closes && closes < input.to ? closes : input.to}`);
    const lastStart = until.minus({ minutes: input.duration });
    const dayStartMs = dayStart.toMillis();
    const openSteps = Math.ceil((earliestOpen.toMillis() - dayStartMs) / stepMs);
    const earliestSteps = earliest ? Math.floor((earliest.toMillis() - dayStartMs) / stepMs) + 1 : 0;
    const skip = Math.max(0, openSteps, earliestSteps);
    for (let start = dayStart.plus({ minutes: skip * input.step }); start <= lastStart && slots.length < input.limit; start = start.plus({ minutes: input.step })) {
      const end = start.plus({ minutes: input.duration });
      slots.push({ starts_at: start.toUTC().toISO()!, ends_at: end.toUTC().toISO()! });
    }
  }
  return slots;
}

export function readVotes(form: URLSearchParams): Votes {
  const votes: Votes = {};
  for (const [key, value] of form) {
    if (!key.startsWith("vote:")) continue;
    const id = key.slice(5);
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) || id in votes) throw new Error("Invalid slot");
    if (value === "") continue;
    if (value !== "yes" && value !== "maybe" && value !== "no") throw new Error("Invalid answer");
    votes[id] = value;
  }
  return votes;
}

const compactUtc = (value: string) => instant(value).toUTC().toFormat("yyyyLLdd'T'HHmmss'Z'");

export function googleCalendarUrl(activity: Activity) {
  const params = new URLSearchParams({ action: "TEMPLATE", text: activity.title,
    dates: `${compactUtc(activity.starts_at)}/${compactUtc(activity.ends_at)}`, ctz: zone });
  if (activity.venue) params.set("location", activity.venue);
  return `https://calendar.google.com/calendar/render?${params}`;
}

function escapeCalendar(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/[,;]/g, character => `\\${character}`);
}

function foldCalendar(line: string) {
  const encoder = new TextEncoder();
  let folded = "";
  let bytes = 0;
  for (const character of line) {
    const width = encoder.encode(character).length;
    if (bytes + width > 75) {
      folded += "\r\n ";
      bytes = 1;
    }
    folded += character;
    bytes += width;
  }
  return folded;
}

export function activityCalendar(activity: Activity, hostname: string) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//ShibaLab//Schedule//JA", "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT", `UID:${activity.id}@${hostname}`, `DTSTAMP:${compactUtc(activity.updated_at)}`,
    `SEQUENCE:${activity.version}`, `DTSTART:${compactUtc(activity.starts_at)}`, `DTEND:${compactUtc(activity.ends_at)}`,
    `SUMMARY:${escapeCalendar(activity.title)}`, `LOCATION:${escapeCalendar(activity.venue)}`,
    `STATUS:${activity.cancelled_at ? "CANCELLED" : "CONFIRMED"}`, "END:VEVENT", "END:VCALENDAR", ""].map(foldCalendar).join("\r\n");
}
