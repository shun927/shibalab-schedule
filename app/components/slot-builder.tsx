import { Check, ChevronLeft, ChevronRight, SlidersHorizontal } from "lucide-react";
import { useId, useState } from "react";
import { DateField, TimeField } from "./date-time";
import { dateKey, formatDate, generateSlots, localDate, localInputToUtc, normalizeTimeInput, timeInput, weekdays } from "../lib/schedule";
import type { CalendarEvent, SlotInput } from "../lib/schedule";
import { parseSlotTextRule } from "../lib/slot-text";

export type CandidateRow = {
  key: number;
  day: string;
  start: string;
  end: string;
  endDay: string;
  /** Original slot metrics when editing an existing poll. */
  existingId?: string;
  tally?: { yes: number; maybe: number; no: number };
};

type TimePreset = { label: string; start: string; end: string };
const baseTimePresets: TimePreset[] = [
  { label: "午前", start: "10:00", end: "12:00" },
  { label: "午後", start: "13:00", end: "16:00" },
  { label: "夕方", start: "18:00", end: "21:00" },
  { label: "終日", start: "10:00", end: "18:00" },
];
const durationPresets = [
  { label: "30分", value: 30 },
  { label: "1時間", value: 60 },
  { label: "2時間", value: 120 },
  { label: "3時間", value: 180 },
] as const;

function eventHoursPresets(event?: CalendarEvent): TimePreset[] {
  const opens = event?.opens_at?.slice(0, 5);
  const closes = event?.closes_at?.slice(0, 5);
  if (!opens || !closes) return baseTimePresets;
  const presets: TimePreset[] = [{ label: "営業時間", start: opens, end: closes }];
  for (const preset of baseTimePresets) {
    if (preset.start >= opens && preset.end <= closes && !(preset.start === opens && preset.end === closes)) {
      presets.push(preset);
    }
  }
  return presets;
}

export function SlotCalendarPicker({
  today, initialDate, activeEvent, rows, onToggleDaySlot, onError,
}: {
  today: string;
  initialDate: string;
  activeEvent?: CalendarEvent;
  rows: CandidateRow[];
  onToggleDaySlot: (day: string, start: string, end: string) => void;
  onError: (message: string) => void;
}) {
  const initialMonthSeed = activeEvent?.starts_on || initialDate || today;
  const [monthKey, setMonthKey] = useState(() => dateKey(localDate(initialMonthSeed).startOf("month")));
  const [syncedEventId, setSyncedEventId] = useState(activeEvent?.id ?? "");
  const [pickStart, setPickStart] = useState(() => activeEvent?.opens_at?.slice(0, 5) ?? "13:00");
  const [pickEnd, setPickEnd] = useState(() => activeEvent?.closes_at?.slice(0, 5) ?? "16:00");
  const [customTimeOpen, setCustomTimeOpen] = useState(false);

  if ((activeEvent?.id ?? "") !== syncedEventId) {
    setSyncedEventId(activeEvent?.id ?? "");
    if (activeEvent) {
      setMonthKey(dateKey(localDate(activeEvent.starts_on).startOf("month")));
      if (activeEvent.opens_at && activeEvent.closes_at) {
        setPickStart(activeEvent.opens_at.slice(0, 5));
        setPickEnd(activeEvent.closes_at.slice(0, 5));
      }
    }
  }

  const month = localDate(monthKey).startOf("month");
  const daysInMonth = month.daysInMonth ?? 0;
  const presets = eventHoursPresets(activeEvent);
  const matchingPreset = presets.some(p => p.start === pickStart && p.end === pickEnd);

  function isDisabledByEvent(dayKey: string, weekday: number) {
    if (!activeEvent) return false;
    return dayKey < activeEvent.starts_on || dayKey >= activeEvent.ends_before || activeEvent.closed_weekdays.includes(weekday);
  }

  function handleDayTap(dayKey: string) {
    const start = normalizeTimeInput(pickStart);
    const end = normalizeTimeInput(pickEnd);
    if (!start || !end || start >= end) {
      onError("終了時刻は開始時刻より後に設定してください。");
      return;
    }
    if (activeEvent?.opens_at && activeEvent?.closes_at) {
      const opens = activeEvent.opens_at.slice(0, 5);
      const closes = activeEvent.closes_at.slice(0, 5);
      if (start < opens || end > closes) {
        onError(`関連イベントの営業時間（${opens}〜${closes}）の範囲内で時間帯を指定してください。`);
        return;
      }
    }
    onToggleDaySlot(dayKey, start, end);
  }

  return <div className="slot-picker stack compact">
    <div className="stack compact">
      <div className="section-heading">
        <span className="subheading">時間帯</span>
        <span className="time-readout">{pickStart}〜{pickEnd}</span>
      </div>
      <div className="time-preset-bar" role="group" aria-label="時間帯プリセット">
        {presets.map(preset => {
          const active = !customTimeOpen && pickStart === preset.start && pickEnd === preset.end;
          return <button key={preset.label} type="button" className="chip" aria-pressed={active}
            onClick={() => { setPickStart(preset.start); setPickEnd(preset.end); setCustomTimeOpen(false); }}>
            <span>{preset.label}</span>
          </button>;
        })}
        <button type="button" className="chip" aria-pressed={customTimeOpen || !matchingPreset}
          onClick={() => setCustomTimeOpen(open => !open)}>
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>時間指定</span>
        </button>
      </div>
      {(customTimeOpen || !matchingPreset) && <div className="form-columns">
        <TimeField label="開始時刻" value={pickStart} onChange={setPickStart} />
        <TimeField label="終了時刻" value={pickEnd} onChange={setPickEnd} />
      </div>}
    </div>

    <div className="multi-date-picker">
      <div className="multi-date-header">
        <button type="button" className="icon-button ghost-button" aria-label="前の月"
          onClick={() => setMonthKey(dateKey(month.minus({ months: 1 })))}><ChevronLeft size={18} aria-hidden="true" /></button>
        <strong aria-live="polite">{month.toFormat("yyyy年M月")}</strong>
        <button type="button" className="icon-button ghost-button" aria-label="次の月"
          onClick={() => setMonthKey(dateKey(month.plus({ months: 1 })))}><ChevronRight size={18} aria-hidden="true" /></button>
      </div>
      <div className="multi-date-weekdays" aria-hidden="true">{weekdays.map(day => <span key={day}>{day}</span>)}</div>
      <div className="multi-date-grid">
        {Array.from({ length: month.weekday - 1 }, (_, i) => <span key={`blank-${i}`} />)}
        {Array.from({ length: daysInMonth }, (_, i) => {
          const day = month.plus({ days: i });
          const key = dateKey(day);
          const daySlots = rows.filter(row => row.day === key);
          const hasCurrent = daySlots.some(row => row.start === pickStart && row.end === pickEnd && !row.endDay);
          const hasOther = daySlots.length > 0 && !hasCurrent;
          const blocked = isDisabledByEvent(key, day.weekday);
          const isPast = key < today;
          return <button key={key} type="button"
            aria-pressed={hasCurrent}
            data-has-other={hasOther || undefined}
            aria-label={`${formatDate(key)}${daySlots.length ? ` · 候補${daySlots.length}件` : ""}${blocked ? "（会期外または休館日）" : ""}`}
            aria-current={key === today ? "date" : undefined}
            disabled={blocked}
            className={`pick-day${isPast ? " past" : ""}${blocked ? " blocked" : ""}`}
            onClick={() => handleDayTap(key)}>
            <span>{day.day}</span>
            {daySlots.length > 1 && <span className="pick-day-badge" aria-hidden="true">{daySlots.length}</span>}
          </button>;
        })}
      </div>
      <p className="field-hint pick-hint">日付をタップして候補に追加・解除</p>
    </div>
  </div>;
}

export function BatchSlotGenerator({
  activeEvent, deadlineValue, initialConditions, existingRowCount = 0, textFeedback, onGenerate, onError,
}: {
  activeEvent?: CalendarEvent;
  deadlineValue: string;
  existingRowCount?: number;
  textFeedback?: { text: string; summary: string; unclear: string[] };
  initialConditions: {
    first: string; last: string; from: string; to: string;
    weekdays: string[]; duration: string; step: string; limit: string; excluded: string;
  };
  onGenerate: (slots: SlotInput[], message: string, mode: "replace" | "append") => void;
  onError: (message: string) => void;
}) {
  const [syncedEventId, setSyncedEventId] = useState(activeEvent?.id ?? "");
  const [slotText, setSlotText] = useState(textFeedback?.text ?? "");
  const [textSummary, setTextSummary] = useState(textFeedback?.summary ?? "");
  const [textUnclear, setTextUnclear] = useState<string[]>(textFeedback?.unclear ?? []);
  const [first, setFirst] = useState(initialConditions.first);
  const [last, setLast] = useState(initialConditions.last);
  const [from, setFrom] = useState(initialConditions.from);
  const [to, setTo] = useState(initialConditions.to);
  const [selectedDays, setSelectedDays] = useState<number[]>(() => initialConditions.weekdays.map(Number).filter(n => n >= 1 && n <= 7));
  const [duration, setDuration] = useState(initialConditions.duration);
  const [step, setStep] = useState(initialConditions.step);
  const [stepTouched, setStepTouched] = useState(false);
  const [limit, setLimit] = useState(initialConditions.limit);
  const [excluded, setExcluded] = useState(initialConditions.excluded);
  const textHintId = useId();

  if ((activeEvent?.id ?? "") !== syncedEventId) {
    setSyncedEventId(activeEvent?.id ?? "");
    if (activeEvent) {
      const eventEnd = dateKey(localDate(activeEvent.ends_before).minus({ days: 1 }));
      setFirst(activeEvent.starts_on);
      setLast(eventEnd);
      if (activeEvent.opens_at && activeEvent.closes_at) {
        setFrom(activeEvent.opens_at.slice(0, 5));
        setTo(activeEvent.closes_at.slice(0, 5));
      }
    }
  }

  function toggleWeekday(dayNumber: number) {
    setSelectedDays(current => current.includes(dayNumber)
      ? current.filter(item => item !== dayNumber)
      : [...current, dayNumber].sort((a, b) => a - b));
  }

  function generateFromValues(
    params: { first: string; last: string; from: string; to: string; duration: number; step: number; weekdays: number[]; excluded: string[]; limit: number },
    mode: "replace" | "append",
  ) {
    const deadlineUtc = deadlineValue ? localInputToUtc(deadlineValue) : null;
    const earliest = new Date(Math.max(Date.now(), deadlineUtc ? Date.parse(deadlineUtc) : 0)).toISOString();
    const generated = generateSlots(params, activeEvent, earliest);
    if (!generated.length) {
      onError("候補が見つかりません。期間・時間帯と、設定済みの場合は回答締切を確認してください。");
      return;
    }
    onGenerate(generated, `${generated.length}件の候補を作成しました。`, mode);
  }

  function handleParseTextClick(event: React.MouseEvent<HTMLButtonElement>) {
    const trimmed = slotText.trim();
    if (!trimmed) {
      event.preventDefault();
      onError("条件の文章を入力してください。");
      return;
    }
    const parsed = parseSlotTextRule(trimmed, Date.now(), activeEvent);
    if (parsed.needsAi) {
      // Fall through to server action (intent=parse_text) so Workers AI can assist
      return;
    }
    event.preventDefault();
    const nextFirst = parsed.conditions.first ?? first;
    const nextLast = parsed.conditions.last ?? last;
    const nextFrom = parsed.conditions.from ?? from;
    const nextTo = parsed.conditions.to ?? to;
    const nextDays = parsed.conditions.weekdays ?? selectedDays;
    const nextDuration = parsed.conditions.duration ?? (Number(duration) || 60);
    const nextStep = parsed.conditions.step ?? nextDuration;
    const nextLimit = parsed.conditions.limit ?? (Number(limit) || 10);
    const nextExcluded = parsed.conditions.excluded ?? excluded.split(/[\s,、]+/).filter(Boolean);

    setFirst(nextFirst);
    setLast(nextLast);
    setFrom(nextFrom);
    setTo(nextTo);
    setSelectedDays(nextDays);
    setDuration(String(nextDuration));
    setStep(String(nextStep));
    setLimit(String(nextLimit));
    setExcluded(nextExcluded.join(" "));
    setTextSummary(parsed.summary);
    setTextUnclear(parsed.unclear);

    if (nextFirst && nextLast && nextFrom && nextTo && nextFrom < nextTo) {
      generateFromValues({
        first: nextFirst, last: nextLast, from: nextFrom, to: nextTo,
        duration: nextDuration, step: nextStep, weekdays: nextDays, excluded: nextExcluded, limit: nextLimit,
      }, existingRowCount > 0 ? "append" : "replace");
    }
  }

  function runGenerate(mode: "replace" | "append", event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    const normFrom = normalizeTimeInput(from);
    const normTo = normalizeTimeInput(to);
    const dur = Number(duration);
    const st = Number(step);
    const lim = Number(limit);
    const excl = excluded.split(/[\s,、]+/).filter(Boolean);
    if (!first || !last || !normFrom || !normTo || normFrom >= normTo
      || !Number.isInteger(dur) || dur < 1 || dur > 1440
      || !Number.isInteger(st) || st < 1 || st > 1440
      || !Number.isInteger(lim) || lim < 1 || lim > 30) {
      onError("候補の期間・時間帯・所要時間を確認してください。");
      return;
    }
    generateFromValues({
      first, last, from: normFrom, to: normTo, duration: dur, step: st,
      weekdays: selectedDays, excluded: excl, limit: lim,
    }, mode);
  }

  return <div className="stack compact">
    <div className="slot-text-bar stack tight">
      <div className="url-import-row">
        <label className="field-label url-import-field">
          <span className="label-text">文章で指定</span>
          <input
            name="slot_text"
            value={slotText}
            maxLength={240}
            onChange={e => setSlotText(e.currentTarget.value)}
            aria-describedby={textSummary || textUnclear.length ? textHintId : undefined}
            placeholder="例 来週の平日夕方に2時間ずつ"
          />
        </label>
        <button
          type="submit"
          name="intent"
          value="parse_text"
          formNoValidate
          className="button secondary url-import-button"
          onClick={handleParseTextClick}
        >条件に反映</button>
      </div>
      {(textSummary || textUnclear.length > 0) && <div id={textHintId} className="slot-text-summary" role="status">
        {textSummary && <p><strong>反映した条件：</strong>{textSummary}</p>}
        {textUnclear.map((note, idx) => <p key={idx} className="slot-text-unclear">要確認：{note}</p>)}
      </div>}
    </div>
    <div className="form-columns">
      <DateField name="first" label="期間の開始" value={first} onChange={next => {
        setFirst(prev => {
          setLast(currentLast => (!currentLast || currentLast === prev || (next && currentLast < next) ? next : currentLast));
          return next;
        });
      }} />
      <DateField name="last" label="期間の最終日" value={last} onChange={setLast} />
    </div>
    <fieldset className="weekday-chips">
      <legend>曜日</legend>
      <div className="chip-row">
        {weekdays.map((day, index) => {
          const num = index + 1;
          return <label key={day} className="weekday-chip">
            <input type="checkbox" name="weekdays" value={num} checked={selectedDays.includes(num)} onChange={() => toggleWeekday(num)} />
            <span>{day}</span>
          </label>;
        })}
      </div>
      <div className="chip-row weekday-presets">
        <button type="button" className="chip small" onClick={() => setSelectedDays([1, 2, 3, 4, 5])}>平日のみ</button>
        <button type="button" className="chip small" onClick={() => setSelectedDays([6, 7])}>土日のみ</button>
        <button type="button" className="chip small" onClick={() => setSelectedDays([])}>毎日</button>
      </div>
    </fieldset>
    <div className="form-columns">
      <TimeField name="from" label="時間帯の開始" value={from} onChange={setFrom} />
      <TimeField name="to" label="時間帯の終了" value={to} onChange={setTo} />
    </div>
    <div className="stack compact">
      <div className="chip-row" role="group" aria-label="1枠の長さ">
        {durationPresets.map(preset => {
          const active = Number(duration) === preset.value;
          return <button key={preset.value} type="button" className="chip" aria-pressed={active}
            onClick={() => {
              setDuration(String(preset.value));
              if (!stepTouched) setStep(String(preset.value));
            }}>
            {active && <Check size={14} aria-hidden="true" />}
            <span>{preset.label}</span>
          </button>;
        })}
      </div>
      <label className="field-label compact-number">
        <span className="label-text">所要時間（分）</span>
        <input name="duration" type="number" min={1} max={1440} value={duration} onChange={event => setDuration(event.currentTarget.value)} />
      </label>
    </div>
    <details className="disclosure compact-disclosure">
      <summary>細かい条件（刻み幅・上限・除外日）</summary>
      <div className="disclosure-body stack compact">
        <div className="form-columns">
          <label className="field-label"><span className="label-text">刻み幅（分）</span>
            <input name="step" type="number" min={1} max={1440} value={step} onChange={event => { setStepTouched(true); setStep(event.currentTarget.value); }} />
          </label>
          <label className="field-label"><span className="label-text">候補数の上限</span>
            <input name="limit" type="number" min={1} max={30} value={limit} onChange={event => setLimit(event.currentTarget.value)} />
          </label>
        </div>
        <label className="field-label"><span className="label-text">除外日（YYYY-MM-DD、空白区切り）</span>
          <input name="excluded" value={excluded} onChange={event => setExcluded(event.currentTarget.value)} placeholder="例 2026-12-20 2026-12-21" />
        </label>
      </div>
    </details>
    <div className="actions">
      <button className="button primary" type="submit" name="intent" value="generate" formNoValidate
        onClick={e => runGenerate("replace", e)}>候補一覧を作る</button>
      <button className="button secondary" type="button" onClick={e => runGenerate("append", e)}>今の候補に追加</button>
    </div>
  </div>;
}

export function slotsToRows(
  slots: (SlotInput & { id?: string; yes?: number; maybe?: number; no?: number })[],
  startKey: number,
): CandidateRow[] {
  return slots.map((row, offset) => {
    const [day, start] = timeInput(row.starts_at).split("T");
    const [endDay, end] = timeInput(row.ends_at).split("T");
    return {
      key: startKey + offset,
      day,
      start,
      end,
      endDay: endDay === day ? "" : endDay,
      existingId: row.id,
      tally: row.yes !== undefined ? { yes: row.yes, maybe: row.maybe ?? 0, no: row.no ?? 0 } : undefined,
    };
  });
}
