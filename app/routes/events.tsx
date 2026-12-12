import { Check, ChevronRight, ExternalLink, Plus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { data, Link, redirect, useLocation, useNavigation } from "react-router";
import type { Route } from "./+types/events";
import { Feedback, PageTitle, StatusMessage } from "../components/common";
import { DateField, DateTimeFields, TimeField } from "../components/date-time";
import { Form } from "../components/form";
import { parseDraft } from "../lib/cli-draft";
import type { CliDraft } from "../lib/cli-draft";
import { membership } from "../lib/access.server";
import { extractEventDraft, loadEventImport, saveEventImport, validateImportUrl } from "../lib/event-import.server";
import type { EventImportDraft, FieldMethod } from "../lib/event-import.server";
import { eventInterest, listEvents, saveEvent } from "../lib/events.server";
import { calendarBack, dateTimeFormValue, eventInput, ids } from "../lib/forms";
import { actionError, readForm } from "../lib/request.server";
import { dateKey, eventWindowText, formatInstant, localDate, normalizeTimeInput, timeInput, weekdays } from "../lib/schedule";
import type { CalendarEvent } from "../lib/schedule";

type EventActionData = {
  saved?: string;
  error?: string;
  values?: Record<string, string>;
  closedWeekdays?: number[];
};

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const events = params.eventId === "new" ? [] : await listEvents(state.env.DB, actor, circle.id, params.eventId);
  const item = events.find(event => event.id === params.eventId);
  if (params.eventId && params.eventId !== "new" && !item) throw new Response(null, { status: 404 });
  const base = `/c/${circle.id}`;
  const query = new URL(request.url).searchParams;
  const edit = params.eventId === "new" || (item?.can_manage === true && query.get("edit") === "1");
  const requestedDate = query.get("date") ?? "";
  const initialDate = params.eventId === "new" && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(requestedDate) && localDate(requestedDate).isValid
    ? requestedDate : "";
  const importParam = params.eventId === "new" ? query.get("import") : null;
  const importedDraft = importParam && ids.safeParse(importParam).success
    ? await loadEventImport(state.env.DB, actor, circle.id, importParam)
    : null;
  return {
    base, events, item, edit, initialDate, importedDraft,
    back: query.has("back") ? calendarBack(query.get("back"), base) : `${base}/events`,
  };
}

function mergeDraftWithEntered(draft: EventImportDraft, entered: Record<string, string>, closedWeekdays: number[]): EventImportDraft {
  const keepString = <K extends keyof EventImportDraft["fields"]>(key: K, current?: string) => {
    const clean = (current ?? "").trim();
    if (!clean) return false;
    (draft.fields as Record<string, unknown>)[key] = clean;
    if (key in draft.methodByField) {
      draft.methodByField[key as keyof EventImportDraft["methodByField"]] = "cited";
    }
    return true;
  };
  keepString("title", entered.title);
  if (entered.kind === "exhibition" || entered.kind === "other") draft.fields.kind = entered.kind;
  keepString("venue", entered.venue);
  keepString("starts_on", entered.starts_on);
  keepString("ends_on", entered.ends_on);
  keepString("opens_at", normalizeTimeInput(entered.opens_at ?? "") ?? "");
  keepString("closes_at", normalizeTimeInput(entered.closes_at ?? "") ?? "");
  keepString("hours", entered.hours);
  keepString("closed_days", entered.closed_days);
  keepString("price", entered.price);
  keepString("reservation", entered.reservation);
  if (closedWeekdays.length) draft.fields.closed_weekdays = closedWeekdays;
  return draft;
}

export async function action({ context, params, request }: Route.ActionArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const form = await readForm(state);
  const entered = Object.fromEntries(form);
  const closedWeekdays = form.getAll("closed_weekdays").map(Number).filter(n => n >= 1 && n <= 7);
  try {
    const eventId = params.eventId === "new" ? null : ids.parse(params.eventId);
    const intent = form.get("intent");
    if (intent === "interest" && eventId) {
      const interested = form.get("interested") === "1";
      await eventInterest(state.env.DB, actor, circle.id, eventId, interested);
      return data<EventActionData>({ saved: interested ? "興味ありに追加しました。" : "興味ありを解除しました。" });
    }
    if (intent === "import" && !eventId) {
      const rawUrl = (entered.source_url ?? "").trim();
      const check = validateImportUrl(rawUrl, { appOrigin: state.origin });
      if (!check.ok) {
        return data<EventActionData>({ error: `${check.reason}手入力で登録できます。`, values: entered, closedWeekdays }, { status: 400 });
      }
      try {
        const draft = await extractEventDraft(state.env, rawUrl, { source: "web" });
        const merged = mergeDraftWithEntered(draft, entered, closedWeekdays);
        const importId = await saveEventImport(state.env.DB, actor, circle.id, merged);
        const query = new URL(request.url).searchParams;
        const nextParams = new URLSearchParams({ import: importId });
        if (query.has("back")) nextParams.set("back", query.get("back")!);
        return redirect(`/c/${circle.id}/events/new?${nextParams}`, { status: 303 });
      } catch {
        return data<EventActionData>({
          error: "このページから情報を読み込めませんでした。URL を出典として残したまま、手入力で登録してください。",
          values: entered,
          closedWeekdays,
        }, { status: 400 });
      }
    }
    const values = eventInput.safeParse({ ...entered, deadline: dateTimeFormValue(entered, "deadline"),
      opens_at: normalizeTimeInput(entered.opens_at ?? "") ?? entered.opens_at,
      closes_at: normalizeTimeInput(entered.closes_at ?? "") ?? entered.closes_at,
      closed_weekdays: form.getAll("closed_weekdays") });
    if (!values.success) {
      return data<EventActionData>({
        error: "入力内容を確認してください。会期、営業時間、出典 URL は指定の形式で入力してください。",
        values: entered,
        closedWeekdays,
      }, { status: 400 });
    }
    const id = await saveEvent(state.env.DB, actor, circle.id, eventId, values.data);
    return redirect(`/c/${circle.id}/events/${id}`, { status: 303 });
  } catch (error) { return actionError(error); }
}

const fieldMethodLabel: Record<FieldMethod, string> = {
  cited: "記載あり",
  inferred: "推定・要確認",
  missing: "記載なし",
};

function FieldSourceBadge({ method, id }: { method?: FieldMethod; id: string }) {
  if (!method) return null;
  return <span id={id} className={`import-badge import-badge-${method}`}>{fieldMethodLabel[method]}</span>;
}

function EventEditor({
  item, initialDate, back, importedDraft, actionData, cli,
}: {
  cli?: CliDraft;
  item?: CalendarEvent;
  initialDate: string;
  back: string;
  importedDraft: EventImportDraft | null;
  actionData?: EventActionData;
}) {
  const navigation = useNavigation();
  const isImporting = navigation.state === "submitting" && navigation.formData?.get("intent") === "import";
  const draft = !item ? importedDraft : null;
  const fallbackVal = (key: string, fromItem?: string, fromDraft?: string) => actionData?.values?.[key] ?? fromItem ?? fromDraft ?? "";

  const initialStart = fallbackVal("starts_on", item?.starts_on, draft?.fields.starts_on || cli?.start || initialDate);
  const initialEnd = fallbackVal(
    "ends_on",
    item ? dateKey(localDate(item.ends_before).minus({ days: 1 })) : undefined,
    draft?.fields.ends_on || cli?.end || cli?.start || initialDate,
  );
  const [kind, setKind] = useState<"exhibition" | "other">(
    (actionData?.values?.kind === "other" || actionData?.values?.kind === "exhibition" ? actionData.values.kind : undefined)
    ?? item?.kind ?? draft?.fields.kind ?? cli?.kind ?? "exhibition",
  );
  const [startsOn, setStartsOn] = useState(initialStart);
  const [endsOn, setEndsOn] = useState(initialEnd);
  const [sourceUrl, setSourceUrl] = useState(() => fallbackVal("source_url", item?.source_url, draft?.fields.source_url));

  const closedWeekdays = actionData?.closedWeekdays ?? item?.closed_weekdays ?? draft?.fields.closed_weekdays ?? [];
  const opensAt = fallbackVal("opens_at", item?.opens_at?.slice(0, 5), draft?.fields.opens_at ?? cli?.open);
  const closesAt = fallbackVal("closes_at", item?.closes_at?.slice(0, 5), draft?.fields.closes_at ?? cli?.close);
  const hoursVal = fallbackVal("hours", item?.hours, draft?.fields.hours);
  const closedDaysVal = fallbackVal("closed_days", item?.closed_days, draft?.fields.closed_days);
  const priceVal = fallbackVal("price", item?.price, draft?.fields.price);
  const reservationVal = fallbackVal("reservation", item?.reservation, draft?.fields.reservation);
  const titleVal = fallbackVal("title", item?.title, draft?.fields.title ?? cli?.title);
  const venueVal = fallbackVal("venue", item?.venue, draft?.fields.venue ?? cli?.venue);

  const hasHours = Boolean(opensAt || closesAt || hoursVal || closedWeekdays.length || closedDaysVal);
  const hasExtra = Boolean(priceVal || reservationVal || item?.deadline || cli?.deadline);
  const isExhibition = kind === "exhibition";

  const methods = draft?.methodByField;
  const inferredCount = methods ? Object.values(methods).filter(m => m === "inferred").length : 0;
  const editorRef = useRef<HTMLDivElement>(null);
  const badgePrefix = useId();

  useEffect(() => {
    if (!draft || inferredCount === 0) return;
    const firstInferred = (Object.entries(draft.methodByField).find(([, m]) => m === "inferred")?.[0]) ?? "";
    if (!firstInferred) return;
    const target = editorRef.current?.querySelector<HTMLElement>(`[name="${firstInferred}"]`);
    target?.focus();
  }, [draft, inferredCount]);

  function handleStartChange(next: string) {
    setStartsOn(prev => {
      setEndsOn(currentEnd => (!currentEnd || currentEnd === prev || (next && currentEnd < next) ? next : currentEnd));
      return next;
    });
  }

  const importStatusMessage = draft
    ? inferredCount > 0
      ? `ページから下書きを読み込みました（推定・要確認 ${inferredCount}件）。内容を確認して保存してください。`
      : "ページから下書きを読み込みました。内容を確認して保存してください。"
    : undefined;

  return <div ref={editorRef} className="workspace-page stack narrow-page editor-page">
    <PageTitle title={item ? "イベント編集" : "イベント登録"}><Link to={back} className="button secondary compact-button">キャンセル</Link></PageTitle>
    <Form method="post" className="panel stack form-panel editor-form">
      <Feedback message={actionData?.error} />
      <StatusMessage message={importStatusMessage} />

      <div className="stack compact">
        <div className="url-import-row">
          <label className="field-label url-import-field">
            <span className="label-text">出典 URL</span>
            <input
              name="source_url"
              type="url"
              inputMode="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={2048}
              value={sourceUrl}
              onChange={e => setSourceUrl(e.currentTarget.value)}
              placeholder="https://..."
            />
          </label>
          {!item && <button
            type="submit"
            name="intent"
            value="import"
            formNoValidate
            className="button secondary url-import-button"
            disabled={isImporting}
          >{isImporting ? "読み込み中..." : "読み込む"}</button>}
        </div>

        <label className="field-label">
          <span className="label-text-row">
            <span className="label-text">タイトル<span className="req-mark" aria-hidden="true">*</span></span>
            <FieldSourceBadge method={methods?.title} id={`${badgePrefix}-title`} />
          </span>
          <input name="title" required maxLength={120} defaultValue={titleVal} placeholder="展示名やイベント名"
            aria-describedby={methods?.title ? `${badgePrefix}-title` : undefined} />
        </label>

        <fieldset className="segment-field">
          <legend>種類</legend>
          <div className="segment-group">
            <label><input type="radio" name="kind" value="exhibition" checked={isExhibition} onChange={() => setKind("exhibition")} /><span>展示</span></label>
            <label><input type="radio" name="kind" value="other" checked={!isExhibition} onChange={() => setKind("other")} /><span>その他</span></label>
          </div>
        </fieldset>

        <div className="form-columns">
          <div className="stack tight">
            <DateField name="starts_on" label={isExhibition ? "会期の開始" : "開始日"} required value={startsOn} onChange={handleStartChange} />
            <FieldSourceBadge method={methods?.starts_on} id={`${badgePrefix}-starts`} />
          </div>
          <div className="stack tight">
            <DateField name="ends_on" label={isExhibition ? "会期の最終日" : "最終日"} required value={endsOn} onChange={setEndsOn} />
            <FieldSourceBadge method={methods?.ends_on} id={`${badgePrefix}-ends`} />
          </div>
        </div>

        <label className="field-label">
          <span className="label-text-row">
            <span className="label-text">会場</span>
            <FieldSourceBadge method={methods?.venue} id={`${badgePrefix}-venue`} />
          </span>
          <input name="venue" maxLength={120} defaultValue={venueVal} placeholder="任意"
            aria-describedby={methods?.venue ? `${badgePrefix}-venue` : undefined} />
        </label>
      </div>

      {draft && draft.evidence.length > 0 && <details className="disclosure compact-disclosure">
        <summary>取り込み元の記載（取得 {formatInstant(draft.fetchedAt)}）</summary>
        <div className="disclosure-body stack compact">
          <dl className="detail-list">
            {draft.evidence.map((entry, idx) => <div key={`${entry.label}-${idx}`}>
              <dt>{entry.label}</dt>
              <dd>{entry.quote}</dd>
            </div>)}
          </dl>
          <p className="field-hint">
            <a className="inline-ext-link" href={draft.fields.source_url} target="_blank" rel="noreferrer">
              元のページを確認<ExternalLink size={13} aria-hidden="true" />
            </a>
          </p>
        </div>
      </details>}

      <details className="disclosure" open={hasHours || Boolean(actionData?.error) || undefined}>
        <summary>{isExhibition ? "営業時間・休館日" : "開催時間・休み"}</summary>
        <div className="disclosure-body stack compact">
          <div className="form-columns">
            <div className="stack tight">
              <TimeField name="opens_at" label="開場時刻" defaultValue={opensAt} />
              <FieldSourceBadge method={methods?.opens_at} id={`${badgePrefix}-opens`} />
            </div>
            <div className="stack tight">
              <TimeField name="closes_at" label="閉場時刻" defaultValue={closesAt} />
              <FieldSourceBadge method={methods?.closes_at} id={`${badgePrefix}-closes`} />
            </div>
          </div>
          <fieldset className="weekday-chips">
            <legend>毎週の休館日</legend>
            <div className="chip-row">
              {weekdays.map((day, index) => <label key={day} className="weekday-chip">
                <input type="checkbox" name="closed_weekdays" value={index + 1} defaultChecked={closedWeekdays.includes(index + 1)} />
                <span>{day}</span>
              </label>)}
            </div>
          </fieldset>
          <div className="form-columns">
            <label className="field-label">
              <span className="label-text-row">
                <span className="label-text">営業時間の補足</span>
                <FieldSourceBadge method={methods?.hours} id={`${badgePrefix}-hours`} />
              </span>
              <input name="hours" maxLength={250} defaultValue={hoursVal} placeholder="例 金曜は20:00まで" />
            </label>
            <label className="field-label">
              <span className="label-text-row">
                <span className="label-text">休館日の補足</span>
                <FieldSourceBadge method={methods?.closed_days} id={`${badgePrefix}-closed`} />
              </span>
              <input name="closed_days" maxLength={250} defaultValue={closedDaysVal} placeholder="例 祝日の場合は翌日" />
            </label>
          </div>
        </div>
      </details>

      <details className="disclosure" open={hasExtra || Boolean(actionData?.error) || undefined}>
        <summary>料金・予約・締切</summary>
        <div className="disclosure-body stack compact">
          <label className="field-label">
            <span className="label-text-row">
              <span className="label-text">料金</span>
              <FieldSourceBadge method={methods?.price} id={`${badgePrefix}-price`} />
            </span>
            <input name="price" maxLength={100} defaultValue={priceVal} placeholder="例 学生 1,000円" />
          </label>
          <label className="field-label">
            <span className="label-text-row">
              <span className="label-text">予約</span>
              <FieldSourceBadge method={methods?.reservation} id={`${badgePrefix}-reservation`} />
            </span>
            <textarea name="reservation" rows={2} maxLength={250} defaultValue={reservationVal} placeholder="例 日時指定チケットが必要" />
          </label>
          <DateTimeFields name="deadline" label="締切（日本時間・任意）" defaultValue={item?.deadline ? timeInput(item.deadline) : cli?.deadline} />
        </div>
      </details>

      <div className="editor-dock">
        <span className="muted">{item ? "変更内容を保存" : "カレンダーに追加されます"}</span>
        <div className="actions">
          <button className="button primary" type="submit" name="intent" value="save">保存</button>
        </div>
      </div>
    </Form>
  </div>;
}

export default function Events({ loaderData: { base, events, item, edit, initialDate, importedDraft, back }, actionData }: Route.ComponentProps) {
  const typedAction = actionData as EventActionData | undefined;
  const { hash } = useLocation();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const cli = ready && edit && !item && !importedDraft ? parseDraft(hash) : undefined;
  if (edit) {
    return <>
      {cli === null && <Feedback message="下書きの形式が正しくありません。CLIで作り直してください。" />}
      {cli && <p className="feedback">CLI の下書きです。内容を確認して保存してください。</p>}
      <EventEditor
        cli={cli ?? undefined}
        key={item?.id ?? (importedDraft ? `import-${importedDraft.fetchedAt}` : cli ? hash : "new")}
        item={item}
        initialDate={initialDate}
        back={item ? `${base}/events/${item.id}` : back}
        importedDraft={importedDraft}
        actionData={typedAction}
      />
    </>;
  }
  if (!item) return <div className="workspace-page stack narrow-page">
    <PageTitle title="イベント"><Link to={`${base}/events/new`} className="button primary"><Plus size={17} aria-hidden="true" />イベント登録</Link></PageTitle>
    <section className="panel"><ul className="item-list full-list">{events.map(event => <li key={event.id}>
      <Link to={`${base}/events/${event.id}`} className="row-link row-accent cal-event">
        <div className="row-body">
          <div className="row-meta">
            <span className="tag cal-event">{event.kind === "exhibition" ? "展示" : "イベント"}</span>
            <span className="muted">{eventWindowText(event)}</span>
            {!!event.interest_count && <span className="muted">· 興味あり {event.interest_count}人</span>}
          </div>
          <strong>{event.title}</strong>
          {event.venue && <span className="muted row-sub">{event.venue}</span>}
        </div>
        <ChevronRight size={16} aria-hidden="true" className="row-chevron" />
      </Link>
    </li>)}</ul>{!events.length && <p className="empty">イベントはありません。</p>}</section>
  </div>;
  const details = [
    ["会期", eventWindowText(item)], ["会場", item.venue], ["料金", item.price],
    ["営業時間", [item.opens_at && item.closes_at ? `${item.opens_at.slice(0, 5)}〜${item.closes_at.slice(0, 5)}` : "", item.hours].filter(Boolean).join(" · ")],
    ["休館日", [item.closed_weekdays.map(number => weekdays[number - 1]).join("・"), item.closed_days].filter(Boolean).join(" · ")],
    ["予約", item.reservation], ["締切", item.deadline && formatInstant(item.deadline)],
    ["興味あり", `${item.interest_count ?? 0}人`],
  ];
  return <div className="workspace-page stack narrow-page">
    <PageTitle title={item.title}><Link className="button secondary compact-button" to={back}>戻る</Link>
      {item.can_manage && <Link className="button secondary compact-button" to={`?${new URLSearchParams({ edit: "1", ...(back !== `${base}/events` ? { back } : {}) })}`}>編集</Link>}</PageTitle>
    <section className="panel stack form-panel">
      <dl className="detail-list">{details.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        {item.source_url && <div><dt>出典</dt><dd><a className="inline-ext-link" href={item.source_url} target="_blank" rel="noreferrer">公式情報を開く<ExternalLink size={14} aria-hidden="true" /></a></dd></div>}
      </dl>
      <Feedback message={typedAction?.error} />
      <StatusMessage message={typedAction?.saved} />
      <div className="actions">
        <Form method="post"><input type="hidden" name="intent" value="interest" /><input type="hidden" name="interested" value={item.interested ? "0" : "1"} />
          <button className="button secondary" aria-pressed={item.interested} type="submit">
            {item.interested && <Check size={15} aria-hidden="true" />}興味あり
          </button>
        </Form>
        <Link className="button primary" to={`${base}/polls/new?event=${item.id}`}>訪問の日程を調整</Link>
      </div>
    </section>
  </div>;
}
