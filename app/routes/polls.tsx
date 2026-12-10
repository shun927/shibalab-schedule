import { Check, ChevronRight, Pencil, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { DateTime } from "luxon";
import { useEffect, useRef, useState } from "react";
import { data, Link, redirect } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/polls";
import { ConfirmDialog, Feedback, PageTitle, ShareLink, StatusMessage } from "../components/common";
import { DateField, DateTimeFields, TimeField } from "../components/date-time";
import { Form } from "../components/form";
import { BatchSlotGenerator, SlotCalendarPicker, slotsToRows } from "../components/slot-builder";
import type { CandidateRow } from "../components/slot-builder";
import { membership } from "../lib/access.server";
import { parseSlotTextService } from "../lib/ai.server";
import { listEvents } from "../lib/events.server";
import { calendarBack, date, dateTimeFormValue, ids, requiredInstant, text, time, title } from "../lib/forms";
import { calendarOAuthConfigured, checkOwnBusySlots, getCalendarConnectionSummary } from "../lib/google-calendar.server";
import { enqueueAvailabilityRefresh, listPendingJobsForActivity, runJob } from "../lib/jobs.server";
import { listPolls, pollDetail } from "../lib/poll-read.server";
import { managePoll, savePoll } from "../lib/poll-write.server";
import { actionError, randomToken, readForm, tokenHash } from "../lib/request.server";
import { choices, dateKey, eventWindowText, formatDate, formatInstant, formatSlot, generateSlots, localDate, localInputToUtc, normalizeTimeInput, readVotes, timeInput, weekdays, zone } from "../lib/schedule";
import type { CalendarEvent, PollDetail, SlotInput, Votes } from "../lib/schedule";
import { memberVote } from "../lib/vote.server";

const pollFields = z.object({ title, description: text(800), deadline: requiredInstant,
  event_id: z.literal("").transform(() => null).or(ids) });
const conditions = z.object({ first: date, last: date, from: time, to: time,
  duration: z.coerce.number().int().min(1).max(1440), step: z.coerce.number().int().min(1).max(1440),
  weekdays: z.array(z.coerce.number().int().min(1).max(7)).max(7),
  excluded: z.array(date).max(90), limit: z.coerce.number().int().min(1).max(30) });
const states = { draft: "下書き", open: "受付中", closed: "受付終了", finalized: "確定", cancelled: "中止" } as const;
const choiceMarks = { yes: "○", maybe: "△", no: "×" } as const;
type PollAction = {
  error?: string;
  link?: string;
  revision?: string;
  generating?: boolean;
  rows?: SlotInput[];
  values?: Record<string, string>;
  days?: string[];
  votes?: Votes;
  saved?: string;
  textFeedback?: { text: string; summary: string; unclear: string[] };
  busyIndexes?: number[];
};
const savedMessages: Partial<Record<"open" | "close" | "unshare" | "cancel" | "invalidate_guest", string>> = {
  open: "回答受付を開始しました。",
  close: "回答受付を締め切りました。",
  unshare: "ゲスト用リンクの公開を停止しました。",
  cancel: "日程調整を中止しました。",
  invalidate_guest: "ゲスト回答を無効にしました。",
};

function readCandidateCount(value: string) {
  if (!/^\d+$/.test(value)) return null;
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 && count <= 30 ? count : null;
}

function candidateFields(form: URLSearchParams, values: Record<string, string>) {
  if (values.candidate_count !== undefined) {
    const count = readCandidateCount(values.candidate_count);
    if (count === null) throw new Error("Invalid candidate count");
    return Array.from({ length: count }, (_, index) => {
      const prefix = `slot_${index}`;
      return [dateTimeFormValue(values, `${prefix}_start`), dateTimeFormValue(values, `${prefix}_end`, values[`${prefix}_start_date`])];
    });
  }
  const starts = form.getAll("slot_start");
  const ends = form.getAll("slot_end");
  if (starts.length !== ends.length || starts.length > 30) throw new Error("Invalid candidate count");
  return starts.map((start, index) => [start, ends[index]]);
}

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const base = `/c/${circle.id}`;
  const query = new URL(request.url).searchParams;
  const back = query.has("back") ? calendarBack(query.get("back"), base) : `${base}/polls`;
  const pollId = params.pollId;
  const creating = pollId === "new";
  const listing = pollId === undefined;
  const parsed = ids.safeParse(pollId);
  if (!listing && !creating && !parsed.success) throw new Response(null, { status: 404 });
  const poll = parsed.success ? await pollDetail(state.env.DB, actor, circle.id, parsed.data) : null;
  if (parsed.success && !poll) throw new Response(null, { status: 404 });
  const editing = creating || (poll?.can_manage === true && query.get("edit") === "1");
  const now = Date.now();
  const today = dateKey(DateTime.fromMillis(now, { zone }));
  const requestedDate = query.get("date") ?? "";
  const initialDate = creating && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(requestedDate) && localDate(requestedDate).isValid ? requestedDate : "";
  const snapshot = editing ? { events: await listEvents(state.env.DB, actor, circle.id), polls: [] }
    : listing ? { events: [], polls: (await listPolls(state.env.DB, actor, circle.id)).map(item => ({
      ...item, statusLabel: item.state === "open" && Date.parse(item.deadline) <= now ? "受付終了" : states[item.state],
    })) } : null;
  const calendarConfigured = calendarOAuthConfigured(state.env);
  const calendarConnection = (editing || poll) && calendarConfigured
    ? await getCalendarConnectionSummary(state.env.DB, actor, circle.id)
    : null;
  const hasFreeBusy = Boolean(calendarConnection?.hasFreeBusy && calendarConnection.status === "active");
  return { base, poll, editing, snapshot, back, event: query.get("event") ?? "", today, initialDate,
    hasFreeBusy, calendarConfigured,
    accepting: poll?.state === "open" && Date.parse(poll.deadline) > now };
}

export async function action({ context, params }: Route.ActionArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const parsed = ids.safeParse(params.pollId);
  if (params.pollId !== "new" && !parsed.success) throw new Response(null, { status: 404 });
  const pollId = parsed.success ? parsed.data : null;
  const form = await readForm(state);
  const values = Object.fromEntries(form);
  const days = form.getAll("weekdays");
  const intent = form.get("intent");
  const editorState = { values, days, revision: state.id };
  const deadlineInput = dateTimeFormValue(values, "deadline");
  let votes: Votes | undefined;
  try {
    if (intent === "parse_text") {
      const slotText = (values.slot_text ?? "").trim();
      if (!slotText) {
        return data<PollAction>({ ...editorState, generating: true, error: "条件の文章を入力してください。" }, { status: 400 });
      }
      const eventId = pollFields.shape.event_id.safeParse(values.event_id ?? "");
      const [event] = eventId.success && eventId.data ? await listEvents(state.env.DB, actor, circle.id, eventId.data) : [];
      const parsedText = await parseSlotTextService(state.env, slotText, { activeEvent: event, source: "web" });
      const nextValues: Record<string, string> = {
        ...values,
        ...(parsedText.conditions.first ? { first: parsedText.conditions.first } : {}),
        ...(parsedText.conditions.last ? { last: parsedText.conditions.last } : {}),
        ...(parsedText.conditions.from ? { from: parsedText.conditions.from } : {}),
        ...(parsedText.conditions.to ? { to: parsedText.conditions.to } : {}),
        ...(parsedText.conditions.duration ? { duration: String(parsedText.conditions.duration) } : {}),
        ...(parsedText.conditions.step ? { step: String(parsedText.conditions.step) } : {}),
        ...(parsedText.conditions.limit ? { limit: String(parsedText.conditions.limit) } : {}),
        ...(parsedText.conditions.excluded ? { excluded: parsedText.conditions.excluded.join(" ") } : {}),
      };
      const nextDays = parsedText.conditions.weekdays ? parsedText.conditions.weekdays.map(String) : days;
      const textFeedback = { text: slotText, summary: parsedText.summary, unclear: parsedText.unclear };
      let generatedRows: SlotInput[] | undefined;
      if (!parsedText.unclear.length) {
        const formConditions = conditions.safeParse({
          ...nextValues,
          from: normalizeTimeInput(nextValues.from ?? ""),
          to: normalizeTimeInput(nextValues.to ?? ""),
          weekdays: nextDays,
          excluded: (nextValues.excluded ?? "").split(/[\s,、]+/).filter(Boolean),
        });
        if (formConditions.success) {
          const deadline = localInputToUtc(deadlineInput);
          const earliest = new Date(Math.max(Date.now(), deadline ? Date.parse(deadline) : 0)).toISOString();
          const built = generateSlots(formConditions.data, event, earliest);
          if (built.length) generatedRows = built;
        }
      }
      return data<PollAction>({
        values: nextValues,
        days: nextDays,
        revision: state.id,
        generating: true,
        rows: generatedRows,
        textFeedback,
        saved: generatedRows?.length ? `${generatedRows.length}件の候補を作成しました。` : undefined,
      });
    }
    if (intent === "check_busy") {
      const pairs = candidateFields(form, values).filter(([start, end]) => start || end);
      const slots = pairs.flatMap(([start, end]) => {
        const starts_at = localInputToUtc(start);
        const ends_at = localInputToUtc(end);
        return starts_at && ends_at && starts_at < ends_at ? [{ starts_at, ends_at }] : [];
      });
      if (!slots.length) {
        return data<PollAction>({ ...editorState, error: "照合する候補日時を追加してください。" }, { status: 400 });
      }
      const checked = await checkOwnBusySlots(state.env, actor, circle.id, slots);
      if (!checked.ok) {
        const msg = checked.reason === "needs_reauth"
          ? "Google カレンダーの再接続が必要です。設定画面から再接続してください。"
          : checked.reason === "not_connected"
            ? "設定画面から Google カレンダーの空き時間確認を許可してください。"
            : "Google カレンダーの予定を確認できませんでした。少し待ってからお試しください。";
        return data<PollAction>({ ...editorState, error: msg }, { status: 400 });
      }
      const busyIndexes = checked.busyFlags.flatMap((busy, index) => busy ? [index] : []);
      return data<PollAction>({
        ...editorState,
        busyIndexes,
        saved: busyIndexes.length ? `自分の予定と重なる候補が${busyIndexes.length}件見つかりました。` : "自分の予定と重なる候補はありませんでした。",
      });
    }
    if (intent === "generate") {
      const formConditions = conditions.safeParse({ ...values, from: normalizeTimeInput(values.from ?? ""), to: normalizeTimeInput(values.to ?? ""),
        weekdays: days, excluded: (values.excluded ?? "").split(/[\s,、]+/).filter(Boolean) });
      const eventId = pollFields.shape.event_id.safeParse(values.event_id ?? "");
      if (!formConditions.success || !eventId.success) return data<PollAction>({ ...editorState, generating: true, error: "候補の期間と時間帯を確認してください。" }, { status: 400 });
      const [event] = eventId.data ? await listEvents(state.env.DB, actor, circle.id, eventId.data) : [];
      if (eventId.data && !event) return data<PollAction>({ ...editorState, generating: true, error: "関連イベントを確認してください。" }, { status: 400 });
      const deadline = localInputToUtc(deadlineInput);
      const earliest = new Date(Math.max(Date.now(), deadline ? Date.parse(deadline) : 0)).toISOString();
      const rows = generateSlots(formConditions.data, event, earliest);
      return data<PollAction>({ ...editorState, rows, generating: true,
        error: rows.length ? undefined : "候補が見つかりません。期間・時間帯と、設定済みの場合は回答締切を確認してください。" });
    }
    if (intent === "save" || intent === "draft") {
      const pairs = candidateFields(form, values).filter(([start, end]) => start || end);
      const slots = pairs.flatMap(([start, end]) => {
        const starts_at = localInputToUtc(start);
        const ends_at = localInputToUtc(end);
        return starts_at && ends_at && starts_at < ends_at ? [{ starts_at, ends_at }] : [];
      });
      if (!slots.length || slots.length !== pairs.length) {
        return data<PollAction>({ ...editorState, error: "候補を1件以上追加し、日付と開始・終了時刻を確認してください。" }, { status: 400 });
      }
      const fields = pollFields.safeParse({ ...values, event_id: values.event_id ?? "", deadline: deadlineInput });
      if (!fields.success) return data<PollAction>({ ...editorState, error: "タイトルと回答締切の日付・時刻を確認してください。" }, { status: 400 });
      const result = await savePoll(state.env.DB, actor, circle.id, pollId,
        pollId ? z.coerce.number().int().positive().parse(form.get("version")) : null,
        { ...fields.data, initial_state: intent === "draft" ? "draft" : "open" }, slots);
      return redirect(`/c/${circle.id}/polls/${result}`, { status: 303 });
    }
    if (!pollId) throw new Response(null, { status: 404 });
    if (intent === "vote") {
      votes = readVotes(form);
      if (!Object.keys(votes).length) return data<PollAction>({ error: "候補を1件以上選んでください。", votes }, { status: 400 });
      await memberVote(state.env.DB, actor, circle.id, pollId, votes);
      return data<PollAction>({ saved: "回答を保存しました。" });
    }
    if (intent === "refresh_availability") {
      const detail = await pollDetail(state.env.DB, actor, circle.id, pollId);
      if (!detail || !detail.can_manage || (detail.state !== "draft" && detail.state !== "open")) {
        throw new Response("この操作を行う権限がありません。", { status: 403 });
      }
      const jobId = await enqueueAvailabilityRefresh(state.env.DB, circle.id, pollId);
      await runJob(state.env, jobId);
      return data<PollAction>({ saved: "メンバーの空き状況を確認しました。" });
    }
    const operation = z.enum(["open", "finalize", "share", "unshare", "close", "cancel", "invalidate_guest"]).parse(intent);
    const token = operation === "share" ? randomToken() : null;
    const value = token ? await tokenHash(token) : operation === "finalize" || operation === "invalidate_guest" ? ids.parse(form.get("value")) : null;
    const result = await managePoll(state.env.DB, actor, circle.id, pollId, operation, value);
    if (operation === "finalize" && result) {
      state.waitUntil((async () => {
        const jobIds = await listPendingJobsForActivity(state.env.DB, result);
        for (const jobId of jobIds) await runJob(state.env, jobId);
      })());
      return redirect(`/c/${circle.id}/activities/${result}`, { status: 303 });
    }
    return data<PollAction>({ link: token ? `${state.origin}/p/${token}` : undefined, saved: savedMessages[operation as keyof typeof savedMessages] });
  } catch (error) {
    const response = actionError(error);
    if (intent === "vote") return data<PollAction>({ ...response.data, votes }, response.init ?? undefined);
    if (intent === "save" || intent === "draft" || intent === "generate" || intent === "parse_text" || intent === "check_busy") {
      return data<PollAction>({ ...editorState, ...response.data, generating: intent === "generate" || intent === "parse_text" }, response.init ?? undefined);
    }
    return response;
  }
}

const confirmations = {
  finalize: { label: "この候補で確定", prompt: "この候補で日程を確定しますか？", confirm: "確定する", style: "button secondary", confirmStyle: "button primary" },
  close: { label: "回答を締め切る", prompt: "回答受付を締め切りますか？", confirm: "締め切る", style: "button secondary", confirmStyle: "button primary" },
  unshare: { label: "公開停止", prompt: "ゲスト用リンクの公開を停止しますか？", confirm: "公開停止する", style: "button secondary", confirmStyle: "button danger" },
  cancel: { label: "調整を中止", prompt: "この日程調整を中止しますか？", confirm: "中止する", style: "button text-button danger-text", confirmStyle: "button danger" },
  invalidate_guest: { label: "ゲスト回答を無効にする", prompt: "このゲスト回答を無効にしますか？", confirm: "無効にする", style: "button text-button danger-text", confirmStyle: "button danger" },
  share: { label: "リンクを再発行", prompt: "ゲスト用リンクを再発行しますか？", confirm: "再発行する", style: "button secondary", confirmStyle: "button primary" },
} as const;

function ConfirmPollAction({ intent, value, description }: { intent: keyof typeof confirmations; value?: string; description?: string }) {
  const { label, prompt, confirm, style, confirmStyle } = confirmations[intent];
  return <ConfirmDialog trigger={label} title={prompt} confirm={confirm} description={description} triggerClassName={style} confirmClassName={confirmStyle}>
    <input type="hidden" name="intent" value={intent} />
    {value && <input type="hidden" name="value" value={value} />}
  </ConfirmDialog>;
}

function isRowComplete(row: CandidateRow) {
  return Boolean(row.day && row.start && row.end);
}

function rowSignature(row: Pick<CandidateRow, "day" | "start" | "end" | "endDay">) {
  return `${row.day}|${row.start}|${row.endDay || row.day}|${row.end}`;
}

function compareRows(a: CandidateRow, b: CandidateRow) {
  if (!a.day && !b.day) return a.key - b.key;
  if (!a.day) return 1;
  if (!b.day) return -1;
  return `${a.day}T${a.start}`.localeCompare(`${b.day}T${b.start}`) || `${a.endDay || a.day}T${a.end}`.localeCompare(`${b.endDay || b.day}T${b.end}`);
}

function formatRowSummary(row: CandidateRow) {
  if (!isRowComplete(row)) return "未入力の候補";
  const endPrefix = row.endDay && row.endDay !== row.day ? `${formatDate(row.endDay)} ` : "";
  return `${formatDate(row.day)} ${row.start}〜${endPrefix}${row.end}`;
}

function formatDeadlineSummary(value: string) {
  const utc = localInputToUtc(value);
  return utc ? formatInstant(utc) : "未設定";
}

function suggestDeadlineForRows(rows: CandidateRow[]) {
  const starts = rows
    .filter(row => row.day && row.start)
    .map(row => localDate(`${row.day}T${row.start}`))
    .filter(dt => dt.isValid)
    .sort((a, b) => a.toMillis() - b.toMillis());
  const earliest = starts[0];
  if (!earliest) return "";
  const now = DateTime.now().setZone(zone);
  const prevEvening = earliest.minus({ days: 1 }).set({ hour: 23, minute: 59, second: 0, millisecond: 0 });
  if (prevEvening > now.plus({ minutes: 5 }) && prevEvening < earliest) return prevEvening.toFormat("yyyy-LL-dd'T'HH:mm");
  const hourBefore = earliest.minus({ hours: 1 }).set({ second: 0, millisecond: 0 });
  if (hourBefore > now.plus({ minutes: 5 })) return hourBefore.toFormat("yyyy-LL-dd'T'HH:mm");
  const tenBefore = earliest.minus({ minutes: 10 }).set({ second: 0, millisecond: 0 });
  if (tenBefore > now) return tenBefore.toFormat("yyyy-LL-dd'T'HH:mm");
  return "";
}

function eventSummaryText(event: CalendarEvent) {
  const parts = [`会期 ${eventWindowText(event)}`];
  if (event.opens_at && event.closes_at) parts.push(`営業時間 ${event.opens_at.slice(0, 5)}〜${event.closes_at.slice(0, 5)}`);
  if (event.closed_weekdays.length) parts.push(`${event.closed_weekdays.map(n => weekdays[n - 1]).join("・")}休館`);
  return parts.join(" · ");
}

function pollShareMessage(poll: PollDetail) {
  const ordered = [...poll.slots].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const first = ordered[0] ? formatSlot(ordered[0]) : "";
  const slotLine = ordered.length > 1 ? `候補：${first} ほか${ordered.length - 1}件` : first ? `候補：${first}` : "";
  return [
    `【日程調整】${poll.title}`,
    slotLine,
    `締切：${formatInstant(poll.deadline)}（日本時間）`,
  ].filter(Boolean).join("\n");
}

function Editor({ poll, events, event, today, initialDate, hasFreeBusy, base, back, result }: {
  poll: PollDetail | null; events: CalendarEvent[]; event: string; today: string; initialDate: string; hasFreeBusy: boolean; base: string; back: string; result?: PollAction;
}) {
  const isEditingExisting = poll !== null;
  const previous = result?.rows?.length ? result.rows : poll?.slots ?? [];
  const get = (name: string, fallback: string = "") => result?.values?.[name] ?? fallback;
  const initialEventId = get("event_id", poll?.event_id ?? event);
  const initialEvent = events.find(item => item.id === initialEventId);
  const [titleValue, setTitleValue] = useState(() => get("title", poll?.title ?? initialEvent?.title ?? ""));
  const [eventId, setEventId] = useState(initialEventId);
  const activeEvent = events.find(item => item.id === eventId);

  const [rows, setRows] = useState<CandidateRow[]>(() => {
    const count = readCandidateCount(get("candidate_count"));
    if (!result?.rows?.length && count !== null) return Array.from({ length: count }, (_, key) => ({
      key, day: get(`slot_${key}_start_date`), start: get(`slot_${key}_start_time`),
      end: get(`slot_${key}_end_time`), endDay: get(`slot_${key}_end_date`),
    }));
    if (!previous.length) return [];
    return slotsToRows(previous, 0);
  });
  const [removedExisting, setRemovedExisting] = useState<CandidateRow[]>([]);
  const [busyKeys, setBusyKeys] = useState<number[]>(() =>
    (result?.busyIndexes ?? []).map(idx => rows[idx]?.key).filter((k): k is number => k !== undefined));
  const [editingKeys, setEditingKeys] = useState<number[]>(() =>
    rows.filter(row => !isRowComplete(row)).map(row => row.key));
  const nextKey = useRef(rows.length);

  const in3Days = `${dateKey(localDate(today).plus({ days: 3 }))}T23:59`;
  const in7Days = `${dateKey(localDate(today).plus({ days: 7 }))}T23:59`;
  const initialDeadline = result?.values?.deadline_date !== undefined
    ? `${get("deadline_date")}T${get("deadline_time")}`
    : get("deadline", poll ? timeInput(poll.deadline) : in3Days);
  const [deadlineValue, setDeadlineValue] = useState(initialDeadline);
  const [deadlineAuto, setDeadlineAuto] = useState(!poll && !result?.values?.deadline_date);
  const [deadlineTouched, setDeadlineTouched] = useState(Boolean(result?.values?.deadline_date || poll));
  const [deadlineOpen, setDeadlineOpen] = useState(() => Boolean(result?.error));

  const [statusMessage, setStatusMessage] = useState(() =>
    result?.saved ?? (result?.generating && result.rows?.length ? `${result.rows.length}件の候補を作成しました。` : ""));
  const [statusVisible, setStatusVisible] = useState(() => Boolean(result?.saved || (result?.generating && result.rows?.length)));
  const [clientError, setClientError] = useState("");
  const statusRef = useRef<HTMLParagraphElement>(null);
  const deadlineHeading = useRef<HTMLHeadingElement>(null);
  const shouldFocusStatus = useRef(Boolean(result?.generating && result.rows?.length));

  useEffect(() => {
    if (shouldFocusStatus.current && statusMessage) {
      shouldFocusStatus.current = false;
      statusRef.current?.focus();
    }
  }, [statusMessage]);

  const description = get("description", poll?.description);

  function maybeAutoFillDeadline(nextRows: CandidateRow[]) {
    if (deadlineTouched) return;
    const suggested = suggestDeadlineForRows(nextRows);
    if (suggested) {
      setDeadlineValue(suggested);
      setDeadlineAuto(true);
    }
  }

  function handleEventChange(nextId: string) {
    const prevEvent = events.find(item => item.id === eventId);
    const nextEvent = events.find(item => item.id === nextId);
    setEventId(nextId);
    if (nextEvent && (!titleValue.trim() || titleValue === prevEvent?.title)) {
      setTitleValue(nextEvent.title);
    }
  }

  function toggleDaySlot(day: string, start: string, end: string) {
    setClientError("");
    const targetSig = rowSignature({ day, start, end, endDay: "" });
    const match = rows.find(row => rowSignature(row) === targetSig);
    if (match) {
      removeRow(match.key);
      setStatusVisible(false);
      setStatusMessage(`${formatDate(day)} ${start}〜${end} を削除しました。`);
      return;
    }
    if (rows.length >= 30) {
      setClientError("候補は最大30件までです。");
      return;
    }
    const merged = [...rows, { key: nextKey.current++, day, start, end, endDay: "" }].sort(compareRows);
    setRows(merged);
    setStatusVisible(false);
    setStatusMessage(`${formatDate(day)} ${start}〜${end} を追加しました。`);
    maybeAutoFillDeadline(merged);
  }

  function handleBatchGenerate(slots: SlotInput[], message: string, mode: "replace" | "append") {
    setClientError("");
    const generatedRows = slotsToRows(slots, nextKey.current);
    nextKey.current += generatedRows.length;
    if (mode === "replace") {
      if (isEditingExisting) {
        const existingToArchive = rows.filter(r => r.existingId);
        if (existingToArchive.length) setRemovedExisting(prev => [...prev, ...existingToArchive]);
      }
      setRows(generatedRows);
      setEditingKeys([]);
      shouldFocusStatus.current = true;
      setStatusVisible(true);
      setStatusMessage(message);
      maybeAutoFillDeadline(generatedRows);
      return;
    }
    const existingSigs = new Set(rows.map(rowSignature));
    const additions: CandidateRow[] = [];
    for (const row of generatedRows) {
      if (rows.length + additions.length >= 30) break;
      const sig = rowSignature(row);
      if (existingSigs.has(sig)) continue;
      existingSigs.add(sig);
      additions.push(row);
    }
    if (!additions.length) {
      setClientError("追加できる新しい候補がありません（重複または上限30件）。");
      return;
    }
    const merged = [...rows, ...additions].sort(compareRows);
    setRows(merged);
    shouldFocusStatus.current = true;
    setStatusVisible(true);
    setStatusMessage(`${additions.length}件の候補を追加しました。`);
    maybeAutoFillDeadline(merged);
  }

  function addManualRow() {
    if (rows.length >= 30) return;
    setClientError("");
    const lastRow = rows[rows.length - 1];
    const tomorrow = dateKey(localDate(today).plus({ days: 1 }));
    const nextDay = lastRow?.day && localDate(lastRow.day).isValid
      ? dateKey(localDate(lastRow.day).plus({ days: 1 }))
      : activeEvent?.starts_on || (initialDate && initialDate > today ? initialDate : tomorrow);
    const start = lastRow?.start || activeEvent?.opens_at?.slice(0, 5) || "13:00";
    const end = lastRow?.end || activeEvent?.closes_at?.slice(0, 5) || "16:00";
    const key = nextKey.current++;
    const nextRows = [...rows, { key, day: nextDay, start, end, endDay: "" }];
    setRows(nextRows);
    setEditingKeys(current => [...current, key]);
    maybeAutoFillDeadline(nextRows);
  }

  function updateRow(key: number, patch: Partial<Omit<CandidateRow, "key">>) {
    setRows(current => current.map(row => row.key === key ? { ...row, ...patch } : row));
  }

  function removeRow(key: number) {
    const target = rows.find(row => row.key === key);
    if (target?.existingId) {
      setRemovedExisting(prev => [...prev, target]);
    }
    setRows(current => current.filter(row => row.key !== key));
    setEditingKeys(current => current.filter(id => id !== key));
    setBusyKeys(current => current.filter(id => id !== key));
  }

  function removeBusyRows() {
    if (!busyKeys.length) return;
    const busySet = new Set(busyKeys);
    const toArchive = rows.filter(row => busySet.has(row.key) && row.existingId);
    if (toArchive.length) setRemovedExisting(prev => [...prev, ...toArchive]);
    const removedCountNow = rows.filter(row => busySet.has(row.key)).length;
    setRows(current => current.filter(row => !busySet.has(row.key)));
    setEditingKeys(current => current.filter(id => !busySet.has(id)));
    setBusyKeys([]);
    setStatusVisible(true);
    setStatusMessage(`自分の予定と重なる${removedCountNow}件の候補を外しました。`);
  }

  function restoreRow(key: number) {
    const target = removedExisting.find(row => row.key === key);
    if (!target || rows.length >= 30) return;
    setRemovedExisting(prev => prev.filter(row => row.key !== key));
    setRows(current => [...current, target].sort(compareRows));
  }

  function toggleEditRow(key: number) {
    setEditingKeys(current => current.includes(key) ? current.filter(id => id !== key) : [...current, key]);
  }

  const suggestedPrevDay = suggestDeadlineForRows(rows);
  const initialConditions = {
    first: get("first", activeEvent?.starts_on ?? initialDate ?? ""),
    last: get("last", activeEvent ? dateKey(localDate(activeEvent.ends_before).minus({ days: 1 })) : initialDate ?? ""),
    from: get("from", activeEvent?.opens_at?.slice(0, 5) ?? "10:00"),
    to: get("to", activeEvent?.closes_at?.slice(0, 5) ?? "18:00"),
    weekdays: result?.days ?? [],
    duration: get("duration", "60"),
    step: get("step", "60"),
    limit: get("limit", "10"),
    excluded: get("excluded", ""),
  };

  const addedCount = isEditingExisting ? rows.filter(r => !r.existingId).length : rows.length;
  const removedCount = removedExisting.length;
  const answeredTotal = poll ? poll.member_answered + poll.guest_count : 0;

  const activeBusyCount = rows.filter(r => busyKeys.includes(r.key)).length;

  const candidateListSection = <div className={`candidate-list-block stack compact${!isEditingExisting && rows.length === 0 ? " is-empty-desktop" : ""}`}>
    <div className="section-heading">
      <h3 className="subheading">{isEditingExisting ? `保存済みの候補（${rows.length} / 30）` : "選択中の候補"}</h3>
      <div className="actions">
        {hasFreeBusy && rows.length > 0 && <button type="submit" name="intent" value="check_busy" formNoValidate className="button secondary compact-button">
          自分の予定と照合
        </button>}
        {activeBusyCount > 0 && <button type="button" className="button secondary compact-button" onClick={removeBusyRows}>
          重なる{activeBusyCount}件を外す
        </button>}
        {isEditingExisting && rows.length < 30 && <button type="button" className="button secondary compact-button" onClick={addManualRow}>
          <Plus aria-hidden="true" size={14} />手動で1件追加
        </button>}
        {!isEditingExisting && rows.length >= 2 && <button type="button" className="button text-button compact-button" onClick={() => {
          setRows([]);
          setEditingKeys([]);
          setBusyKeys([]);
          setStatusMessage("");
          setStatusVisible(false);
        }}>すべて削除</button>}
      </div>
    </div>

    {rows.length === 0 ? (
      <p className="empty-box">{isEditingExisting ? "候補がありません。下の「候補を追加する」から追加してください。" : "カレンダーの日付をタップするとここに候補が追加されます。"}</p>
    ) : (
      <div className="slot-list">
        {rows.map((row, index) => {
          const prefix = `slot_${index}`;
          const expanded = editingKeys.includes(row.key) || !isRowComplete(row);
          if (!expanded) {
            return <div key={row.key} className="candidate-row slot-item">
              <input type="hidden" name={`${prefix}_start_date`} value={row.day} />
              <input type="hidden" name={`${prefix}_start_time`} value={row.start} />
              <input type="hidden" name={`${prefix}_end_time`} value={row.end} />
              <input type="hidden" name={`${prefix}_end_date`} value={row.endDay} />
              <div className="slot-summary-group">
                <span className="slot-index">{index + 1}</span>
                <div className="slot-summary-text">
                  <strong>{formatRowSummary(row)}</strong>
                  {busyKeys.includes(row.key) && <span className="tag cal-deadline slot-busy-tag">予定あり</span>}
                  {isEditingExisting && (row.tally
                    ? <span className="slot-tally">○{row.tally.yes} △{row.tally.maybe} ×{row.tally.no}</span>
                    : <span className="tag cal-activity">新規</span>)}
                </div>
              </div>
              <span className="slot-actions">
                <button type="button" className="button text-button compact-button" aria-label={`候補 ${index + 1}を編集`}
                  onClick={() => toggleEditRow(row.key)}><Pencil size={14} aria-hidden="true" />編集</button>
                <button type="button" className="icon-button compact-icon" aria-label={`候補 ${index + 1}を削除`}
                  onClick={() => removeRow(row.key)}><Trash2 size={15} aria-hidden="true" /></button>
              </span>
            </div>;
          }
          return <fieldset key={row.key} className="candidate-row editing">
            <legend>候補 {index + 1}</legend>
            <div className="candidate-fields">
              <DateField name={`${prefix}_start_date`} label="日付" value={row.day} onChange={day => updateRow(row.key, { day })} />
              <TimeField name={`${prefix}_start_time`} label="開始時刻" value={row.start} onChange={start => updateRow(row.key, { start })} />
              <TimeField name={`${prefix}_end_time`} label="終了時刻" value={row.end} onChange={end => updateRow(row.key, { end })} />
            </div>
            <div className="actions candidate-options">
              <details className="candidate-end-day" open={!!row.endDay || undefined}>
                <summary>終了日を変更</summary>
                <DateField name={`${prefix}_end_date`} label="終了日" value={row.endDay} onChange={endDay => updateRow(row.key, { endDay })} />
              </details>
              <div className="actions">
                {isRowComplete(row) && <button type="button" className="button secondary compact-button"
                  onClick={() => toggleEditRow(row.key)}>完了</button>}
                <button aria-label={`候補 ${index + 1}を削除`} className="button text-button danger-text compact-button" type="button"
                  onClick={() => removeRow(row.key)}>削除</button>
              </div>
            </div>
          </fieldset>;
        })}
      </div>
    )}

    {removedExisting.length > 0 && <div className="stack compact removed-list">
      <span className="subheading">削除予定（保存時に集計から除外）</span>
      {removedExisting.map(row => <div key={row.key} className="slot-item removed">
        <span className="slot-summary"><s>{formatRowSummary(row)}</s></span>
        <button type="button" className="button text-button compact-button" onClick={() => restoreRow(row.key)}>
          <RotateCcw size={14} aria-hidden="true" />元に戻す
        </button>
      </div>)}
    </div>}
  </div>;

  const deadlineSection = <section className="stack compact poll-editor-section" aria-labelledby="deadline-heading"
    hidden={!isEditingExisting && !deadlineOpen}>
    <div className="section-heading">
      <h2 ref={deadlineHeading} id="deadline-heading" tabIndex={-1}>回答締切</h2>
      <p className="muted">日本時間</p>
    </div>
    <div className="chip-row" role="group" aria-label="回答締切のプリセット">
      {suggestedPrevDay && <button type="button" className="chip" aria-pressed={deadlineValue === suggestedPrevDay}
        onClick={() => { setDeadlineValue(suggestedPrevDay); setDeadlineTouched(true); setDeadlineAuto(false); }}>
        {deadlineValue === suggestedPrevDay && <Check size={14} aria-hidden="true" />}
        <span>最初の候補の前日</span>
      </button>}
      <button type="button" className="chip" aria-pressed={deadlineValue === in3Days}
        onClick={() => { setDeadlineValue(in3Days); setDeadlineTouched(true); setDeadlineAuto(false); }}>
        {deadlineValue === in3Days && <Check size={14} aria-hidden="true" />}
        <span>3日後 23:59</span>
      </button>
      <button type="button" className="chip" aria-pressed={deadlineValue === in7Days}
        onClick={() => { setDeadlineValue(in7Days); setDeadlineTouched(true); setDeadlineAuto(false); }}>
        {deadlineValue === in7Days && <Check size={14} aria-hidden="true" />}
        <span>1週間後 23:59</span>
      </button>
    </div>
    <DateTimeFields name="deadline" label="回答締切の日時（日本時間）" value={deadlineValue}
      onChange={next => { setDeadlineValue(next); setDeadlineTouched(true); setDeadlineAuto(false); }} required hideLegend />
    {deadlineAuto && <p className="field-hint">最初の候補に合わせて自動設定しました。</p>}
  </section>;

  const optionalMetaFields = <div className="stack compact">
    {events.length > 0 ? <div className="stack compact">
      <label className="field-label">
        <span className="label-text">関連イベント</span>
        <select name="event_id" value={eventId} onChange={e => handleEventChange(e.currentTarget.value)}>
          <option value="">なし</option>
          {events.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
      </label>
      {activeEvent && <p className="field-hint">{eventSummaryText(activeEvent)}</p>}
    </div> : <input type="hidden" name="event_id" value="" />}
    <label className="field-label">
      <span className="label-text">メモ</span>
      <textarea name="description" rows={2} maxLength={800} defaultValue={description} placeholder="集合場所や持ち物など（任意）" />
    </label>
  </div>;

  const cancelHref = poll ? `${base}/polls/${poll.id}${back !== `${base}/polls` ? `?${new URLSearchParams({ back })}` : ""}` : back;

  return <div className={`workspace-page stack poll-editor-page editor-page${isEditingExisting ? " narrow-page" : " poll-create-page"}`}>
    <PageTitle title={isEditingExisting ? "候補を編集" : "日程調整を作成"}>
      <Link className="button secondary compact-button" to={cancelHref}>キャンセル</Link>
    </PageTitle>
    <Form method="post" className="panel stack form-panel editor-form">
      <Feedback message={clientError || result?.error} />
      {poll && <input type="hidden" name="version" value={poll.version} />}
      <input type="hidden" name="candidate_count" value={rows.length} />

      {isEditingExisting ? <>
        {answeredTotal > 0 && <p className="feedback">回答済み {answeredTotal}人：日時を変更・削除した候補の回答は集計から外れます。</p>}

        {statusMessage && <p role="status" ref={statusRef} tabIndex={-1} className={statusVisible ? "feedback success" : "sr-only"}>{statusMessage}</p>}

        {candidateListSection}

        <details className="disclosure" open={Boolean(result?.generating) || undefined}>
          <summary>候補を追加する（カレンダー・条件から自動作成）</summary>
          <div className="disclosure-body stack">
            <SlotCalendarPicker today={today} initialDate={initialDate} activeEvent={activeEvent} rows={rows}
              onToggleDaySlot={toggleDaySlot} onError={msg => { setClientError(msg); setStatusMessage(""); setStatusVisible(false); }} />
            <details className="disclosure compact-disclosure" open={Boolean(result?.generating) || undefined}>
              <summary>曜日・期間からまとめて作る</summary>
              <div className="disclosure-body">
                <BatchSlotGenerator activeEvent={activeEvent} deadlineValue={deadlineTouched ? deadlineValue : ""} initialConditions={initialConditions}
                  existingRowCount={rows.length} textFeedback={result?.textFeedback}
                  onGenerate={handleBatchGenerate} onError={msg => { setClientError(msg); setStatusMessage(""); setStatusVisible(false); }} />
              </div>
            </details>
          </div>
        </details>

        <details className="disclosure" open={Boolean(result?.error) || undefined}>
          <summary>タイトル・メモ・締切を編集</summary>
          <div className="disclosure-body stack compact">
            <label className="field-label">
              <span className="label-text">タイトル<span className="req-mark" aria-hidden="true">*</span></span>
              <input name="title" required maxLength={120} value={titleValue} onChange={e => setTitleValue(e.currentTarget.value)} />
            </label>
            {optionalMetaFields}
            {deadlineSection}
          </div>
        </details>
      </> : <>
        <div className="stack compact">
          <label className="field-label">
            <span className="label-text">タイトル<span className="req-mark" aria-hidden="true">*</span></span>
            <input name="title" required maxLength={120} value={titleValue} onChange={e => setTitleValue(e.currentTarget.value)}
              placeholder="日程調整のタイトル" />
          </label>
          {activeEvent && <p className="field-hint">関連イベント：{activeEvent.title}（{eventSummaryText(activeEvent)}）</p>}
        </div>

        <section className="stack compact poll-editor-section" aria-labelledby="candidate-heading">
          <div className="section-heading">
            <h2 id="candidate-heading">候補日時</h2>
            <span className="muted">{rows.length} / 30</span>
          </div>

          <div className="poll-picker-grid">
            <SlotCalendarPicker today={today} initialDate={initialDate} activeEvent={activeEvent} rows={rows}
              onToggleDaySlot={toggleDaySlot} onError={msg => { setClientError(msg); setStatusMessage(""); setStatusVisible(false); }} />
            {candidateListSection}
          </div>

          {statusMessage && <p role="status" ref={statusRef} tabIndex={-1} className={statusVisible ? "feedback success" : "sr-only"}>{statusMessage}</p>}
        </section>

        <details className="disclosure" open={Boolean(result?.generating || description || eventId) || undefined}>
          <summary>詳細設定（メモ・関連イベント・一括作成）</summary>
          <div className="disclosure-body stack">
            {optionalMetaFields}
            {rows.length < 30 && <div className="actions">
              <button type="button" className="button secondary compact-button" onClick={addManualRow}>
                <Plus aria-hidden="true" size={14} />手動で1件追加
              </button>
            </div>}
            <details className="disclosure compact-disclosure" open={Boolean(result?.generating) || undefined}>
              <summary>曜日・期間からまとめて作る</summary>
              <div className="disclosure-body">
                <BatchSlotGenerator activeEvent={activeEvent} deadlineValue={deadlineTouched ? deadlineValue : ""} initialConditions={initialConditions}
                  existingRowCount={rows.length} textFeedback={result?.textFeedback}
                  onGenerate={handleBatchGenerate} onError={msg => { setClientError(msg); setStatusMessage(""); setStatusVisible(false); }} />
              </div>
            </details>
          </div>
        </details>

        {deadlineSection}
      </>}

      <div className="editor-dock">
        <div className="editor-dock-summary">
          {isEditingExisting ? (
            <span className="muted">
              {addedCount || removedCount ? `追加 ${addedCount} · 削除 ${removedCount}` : `候補 ${rows.length}件`}
            </span>
          ) : (
            <div className="dock-deadline">
              <span className="muted">締切</span>
              <strong>{formatDeadlineSummary(deadlineValue)}</strong>
              <button type="button" className="button text-button compact-button" onClick={() => {
                setDeadlineOpen(open => {
                  const next = !open;
                  if (next) setTimeout(() => deadlineHeading.current?.focus(), 0);
                  return next;
                });
              }}>{deadlineOpen ? "閉じる" : "変更"}</button>
            </div>
          )}
        </div>
        <div className="actions">
          {!isEditingExisting && <button type="submit" className="button secondary compact-button" name="intent" value="draft">下書き</button>}
          <button type="submit" className="button primary compact-button" name="intent" value="save">{isEditingExisting ? "変更を保存" : "調整を作成"}</button>
        </div>
      </div>
    </Form>
  </div>;
}

function UnifiedPollSlotRow({ slot, vote, accepting, isBest, totalResponders, onVoteChange }: {
  slot: PollDetail["slots"][number];
  vote?: Votes[string];
  accepting: boolean;
  isBest: boolean;
  totalResponders: number;
  onVoteChange: () => void;
}) {
  const [selected, setSelected] = useState(Boolean(vote));
  const yesRatio = totalResponders > 0 ? Math.round((slot.yes / totalResponders) * 100) : 0;
  return <div className={`poll-slot-card${isBest ? " is-best" : ""}`}>
    <div className="poll-slot-top">
      <div className="poll-slot-title">
        <strong>{formatSlot(slot)}</strong>
        <span className="poll-slot-badges">
          {slot.my_busy && <span className="tag cal-deadline slot-busy-tag">予定あり</span>}
          {isBest && <span className="tag poll-best">最多</span>}
        </span>
      </div>
      <div className="poll-slot-tally">
        <span className="tally-yes">○ {slot.yes}</span>
        <span>△ {slot.maybe}</span>
        <span>× {slot.no}</span>
        <span className="muted">未 {slot.unanswered}</span>
        {slot.checked_count !== undefined && slot.checked_count >= 3 && (
          <span className="availability-pill">空き {slot.free_count} / {slot.checked_count}</span>
        )}
      </div>
    </div>
    {totalResponders > 0 && <div className="tally-bar" aria-hidden="true"><span style={{ width: `${yesRatio}%` }} /></div>}
    {accepting && <fieldset className="inline-vote">
      <legend className="sr-only">{formatSlot(slot)}の自分の回答</legend>
      <div className="vote-choices">
        {choices.map(choice => <label className="vote-choice" data-choice={choice.value} key={choice.value}>
          <input name={`vote:${slot.id}`} type="radio" value={choice.value} defaultChecked={vote === choice.value}
            onChange={() => { setSelected(true); onVoteChange(); }} />
          <span><span className="choice-mark" aria-hidden="true">{choiceMarks[choice.value]}</span> {choice.label}</span>
        </label>)}
        {selected && <label className="vote-choice clear-vote">
          <input name={`vote:${slot.id}`} type="radio" value="" onChange={onVoteChange} />
          <span><X size={13} aria-hidden="true" />選択を解除</span>
        </label>}
      </div>
    </fieldset>}
  </div>;
}

export default function Polls({ loaderData, actionData }: Route.ComponentProps) {
  const { base, poll, editing, snapshot, event, today, initialDate, back, accepting, hasFreeBusy, calendarConfigured } = loaderData;
  const result = actionData as PollAction | undefined;
  const [votesDirty, setVotesDirty] = useState(false);

  if (editing) return <Editor key={result?.revision ?? poll?.id ?? "new"} base={base} back={back} poll={poll} events={snapshot?.events ?? []}
    event={event} today={today} initialDate={initialDate} hasFreeBusy={hasFreeBusy} result={result} />;
  if (!poll) return <div className="workspace-page stack narrow-page">
    <PageTitle title="日程調整"><Link className="button primary" to={`${base}/polls/new`}><Plus size={17} aria-hidden="true" />日程調整を作成</Link></PageTitle>
    <section className="panel"><ul className="item-list full-list">
      {snapshot?.polls.map(item => <li key={item.id}><Link to={`${base}/polls/${item.id}`} className={`row-link row-accent cal-${item.state === "finalized" ? "activity" : item.state === "cancelled" ? "deadline" : "candidate"}`}>
        <div className="row-body">
          <div className="row-meta">
            <span className={`tag cal-${item.state === "finalized" ? "activity" : item.state === "cancelled" ? "deadline" : "candidate"}`}>{item.statusLabel}</span>
            {item.state !== "finalized" && item.state !== "cancelled" && <span className="muted">締切 {formatInstant(item.deadline)}</span>}
          </div>
          <strong>{item.title}</strong>
        </div>
        <ChevronRight size={16} aria-hidden="true" className="row-chevron" />
      </Link></li>)}
    </ul>{!snapshot?.polls.length && <p className="empty">日程調整はありません。</p>}</section>
  </div>;

  const canFinalize = poll.can_manage && ["open", "closed"].includes(poll.state);
  const isDraft = poll.state === "draft";
  const canShare = poll.can_manage && accepting;
  const activityHref = poll.activity_id
    ? `${base}/activities/${poll.activity_id}${back.startsWith(`${base}?`) ? `?${new URLSearchParams({ back })}` : ""}`
    : null;
  const votes = result?.votes ?? poll.my_votes;
  const maxYes = Math.max(0, ...poll.slots.map(slot => slot.yes));
  const totalResponders = poll.member_total + poll.guest_count;

  return <div className="workspace-page stack narrow-page">
    <PageTitle title={poll.title}>
      <Link className="button secondary compact-button" to={back}>戻る</Link>
      {poll.can_manage && (poll.state === "draft" || poll.state === "open") && <Link className="button secondary compact-button"
        to={`?${new URLSearchParams({ edit: "1", ...(back !== `${base}/polls` ? { back } : {}) })}`}>候補を編集</Link>}
    </PageTitle>
    <Feedback message={result?.error} />
    <StatusMessage message={result?.saved} />

    <section className="panel form-panel stack compact">
      <div className="actions">
        <span className={`tag cal-${poll.state === "finalized" ? "activity" : poll.state === "cancelled" ? "deadline" : "candidate"}`}>{poll.state === "open" && !accepting ? "受付終了" : states[poll.state]}</span>
        <span className="muted">締切 <time dateTime={poll.deadline}>{formatInstant(poll.deadline)}</time></span>
      </div>
      {poll.description && <p className="prose-text">{poll.description}</p>}
      <div className="poll-stats">
        <span>メンバー回答 <strong>{poll.member_answered} / {poll.member_total}</strong></span>
        <span>ゲスト回答 <strong>{poll.guest_count}</strong>人</span>
      </div>

      {poll.can_manage && isDraft && <Form method="post">
        <button type="submit" className="button primary" name="intent" value="open">回答受付を開始</button>
      </Form>}

      {canShare && result?.link && <ShareLink
        label="ゲスト用の回答リンク"
        url={result.link}
        primaryCopy
        shareTitle={`${poll.title} の日程調整`}
        shareText={pollShareMessage(poll)}
        hint="このリンクはこの画面でのみ表示されます。後で再発行すると前のリンクは使えなくなります。"
      />}

      {canShare && !result?.link && !poll.has_share && <div className="stack compact">
        <p className="field-hint">登録不要で回答できるリンクを発行します（タイトル・締切はプレビュー表示）。</p>
        <div className="actions">
          <Form method="post">
            <button className="button primary" type="submit" name="intent" value="share">ゲスト用リンクを作る</button>
          </Form>
          {canFinalize && <ConfirmPollAction intent="close" description="締め切ると回答受付を再開できず、候補の確定に進めます。" />}
        </div>
      </div>}

      {canShare && !result?.link && poll.has_share && <div className="actions">
        <span className="field-hint">ゲスト用リンク公開中（再発行・停止は下の「調整の管理」から）</span>
        {canFinalize && <ConfirmPollAction intent="close" description="締め切ると回答受付を再開できず、候補の確定に進めます。" />}
      </div>}

      {canShare && result?.link && canFinalize && <div className="actions">
        <ConfirmPollAction intent="close" description="締め切ると回答受付を再開できず、候補の確定に進めます。" />
      </div>}

      {canFinalize && !accepting && <div><a className="button primary" href="#poll-results">候補を選んで確定</a></div>}
      {activityHref && <div><Link className="button primary" to={activityHref}>確定予定を表示</Link></div>}
    </section>

    <section id="poll-results" className="panel form-panel stack compact" tabIndex={-1}>
      <div className="section-heading">
        <h2>{accepting ? "候補の集計と自分の回答" : "候補別の集計"}</h2>
        <div className="actions">
          {calendarConfigured && poll.can_manage && (poll.state === "draft" || accepting) && (
            <Form method="post">
              <button type="submit" name="intent" value="refresh_availability" className="button secondary compact-button">メンバーの空きを確認</button>
            </Form>
          )}
          <span className="muted">{poll.slots.length}件</span>
        </div>
      </div>
      {(poll.availability_checked ?? 0) > 0 && (
        <p className="field-hint availability-note">
          {(poll.availability_checked ?? 0) >= 3
            ? `カレンダー確認済み ${poll.availability_checked}人（未確認・不明 ${Math.max(0, poll.member_total - (poll.availability_checked ?? 0))}人）。空き状況は出欠回答の代わりではありません。`
            : "空き共有に同意したメンバーが3人未満のため、空き人数は非表示です。"}
        </p>
      )}

      {accepting ? (
        <Form method="post" className="stack compact" onSubmit={() => setVotesDirty(false)}>
          <div className="poll-slot-list">
            {poll.slots.map(slot => <UnifiedPollSlotRow
              key={slot.id}
              slot={slot}
              vote={votes[slot.id]}
              accepting
              isBest={maxYes > 0 && slot.yes === maxYes}
              totalResponders={totalResponders}
              onVoteChange={() => setVotesDirty(true)}
            />)}
          </div>
          <div className={`vote-save-bar${votesDirty ? " is-dirty" : ""}`}>
            <button className="button primary" type="submit" name="intent" value="vote">回答を保存</button>
          </div>
        </Form>
      ) : (
        <div className="poll-slot-list">
          {poll.slots.map(slot => <div key={slot.id} className="stack compact">
            <UnifiedPollSlotRow
              slot={slot}
              accepting={false}
              isBest={maxYes > 0 && slot.yes === maxYes}
              totalResponders={totalResponders}
              onVoteChange={() => {}}
            />
            {canFinalize && <div className="actions"><ConfirmPollAction intent="finalize" value={slot.id} description={formatSlot(slot)} /></div>}
          </div>)}
        </div>
      )}
    </section>

    {poll.can_manage && (poll.has_share || poll.guest_respondents.length > 0 || isDraft || canFinalize) && <details className="panel disclosure manage-disclosure">
      <summary>調整の管理</summary>
      <div className="disclosure-body stack compact">
        {canShare && poll.has_share && <div className="actions">
          <ConfirmPollAction intent="share" description="以前のリンクは使えなくなります。既存のゲストは同じブラウザからも回答を編集できなくなるため、重複回答に注意してください。" />
          <ConfirmPollAction intent="unshare" />
        </div>}
        {!canShare && poll.has_share && <div className="actions"><ConfirmPollAction intent="unshare" /></div>}
        {poll.guest_respondents.length > 0 && <ul className="item-list result-list">{poll.guest_respondents.map(guest => <li key={guest.id}>
          <span>{guest.name}</span><ConfirmPollAction intent="invalidate_guest" value={guest.id} description={guest.name} />
        </li>)}</ul>}
        {(isDraft || canFinalize) && <div className="actions">
          <ConfirmPollAction intent="cancel" description="中止した日程調整は元に戻せません。" />
        </div>}
      </div>
    </details>}
  </div>;
}
