import { CalendarRange, ChevronDown, ChevronLeft, ChevronRight, List, ListChecks, Plus, SlidersHorizontal } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Form, Link, useLocation, useSubmit } from "react-router";
import type { Route } from "./+types/calendar";
import { membership } from "../lib/access.server";
import { calendarWindow } from "../lib/calendar.server";
import { dateKey, formatDate, formatTime, instant, localDate, weekdays, zone } from "../lib/schedule";
import type { Activity, CalendarEvent, Poll } from "../lib/schedule";
import { DateTime } from "luxon";

const MonthCalendar = lazy(() => import("../components/month-calendar"));
const desktopCalendarQuery = "(min-width: 1060px)";
const legend = { activity: "確定予定", event: "イベント・会期", candidate: "調整候補", deadline: "締切" } as const;
type CalendarType = keyof typeof legend;
export type MonthEntry = { id: string; title: string; start: string; end?: string; type: CalendarType; allDay: boolean; href: string };
const categories = Object.keys(legend) as CalendarType[];
type CalendarSnapshot = {
  events: Pick<CalendarEvent, "id" | "title" | "starts_on" | "ends_before" | "deadline">[];
  polls: Pick<Poll, "id" | "title" | "state" | "deadline" | "slots">[];
  activities: Pick<Activity, "id" | "title" | "starts_at" | "ends_at" | "cancelled_at">[];
};

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const query = new URL(request.url).searchParams;
  const today = dateKey(DateTime.now().setZone(zone));
  const requested = query.get("date") ?? "";
  const selected = /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(requested) && localDate(requested).isValid ? requested : today;
  const month = localDate(selected).startOf("month");
  const snapshot = await calendarWindow(state.env.DB, actor, circle.id, dateKey(month), dateKey(month.plus({ months: 1 })));
  const filters = query.has("filter") ? categories.filter(kind => query.getAll("kind").includes(kind)) : categories;
  return { snapshot, circleId: circle.id, selected, today, filters, view: query.get("view") === "list" ? "list" : "month" } as const;
}

function calendarItems(data: CalendarSnapshot, base: string): MonthEntry[] {
  const events: MonthEntry[] = data.events.flatMap(event => [
    { id: event.id, title: event.title, start: event.starts_on, end: event.ends_before, type: "event", allDay: true, href: `${base}/events/${event.id}` },
    ...(event.deadline ? [{ id: `${event.id}-deadline`, title: event.title, start: event.deadline,
      type: "deadline" as const, allDay: false, href: `${base}/events/${event.id}` }] : []),
  ]);
  const polls: MonthEntry[] = data.polls.filter(poll => poll.state === "open").flatMap(poll => [
    { id: `${poll.id}-deadline`, title: poll.title, start: poll.deadline, type: "deadline", allDay: false, href: `${base}/polls/${poll.id}` },
    ...poll.slots.map(slot => ({ id: slot.id, title: poll.title, start: slot.starts_at, end: slot.ends_at,
      type: "candidate" as const, allDay: false, href: `${base}/polls/${poll.id}` })),
  ]);
  const activities: MonthEntry[] = data.activities.filter(activity => !activity.cancelled_at).map(activity => ({
    id: activity.id, title: activity.title, start: activity.starts_at, end: activity.ends_at,
    type: "activity", allDay: false, href: `${base}/activities/${activity.id}`,
  }));
  return [...events, ...polls, ...activities];
}

function occursOn(entry: MonthEntry, day: string) {
  if (entry.allDay) return entry.start <= day && (!entry.end || entry.end > day);
  const start = localDate(day);
  const end = start.plus({ days: 1 });
  const timestamp = instant(entry.start);
  return timestamp < end && (entry.end ? instant(entry.end) > start : timestamp >= start);
}

function entryStartMillis(entry: MonthEntry) {
  const time = entry.allDay ? localDate(entry.start) : instant(entry.start);
  return time.isValid ? time.toMillis() : Number.MAX_SAFE_INTEGER;
}

function compareEntries(a: MonthEntry, b: MonthEntry) {
  const diff = entryStartMillis(a) - entryStartMillis(b);
  if (diff !== 0) return diff;
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  return a.title.localeCompare(b.title, "ja") || a.id.localeCompare(b.id);
}

function NativeMonth({ selected, today, entries, toDay }: {
  selected: string; today: string; entries: MonthEntry[]; toDay: (day: string) => string;
}) {
  const month = localDate(selected).startOf("month");
  const days = Array.from({ length: month.daysInMonth ?? 0 }, (_, i) => month.plus({ days: i }));
  return <div className="native-month">
    <div className="month-weekdays" aria-hidden="true">{weekdays.map(day => <span key={day}>{day}</span>)}</div>
    <div className="month-grid">
      {Array.from({ length: month.weekday - 1 }, (_, i) => <span key={`blank-${i}`} />)}
      {days.map(day => {
        const key = dateKey(day);
        const labels = categories.filter(type => entries.some(entry => entry.type === type && occursOn(entry, key)));
        return <Link key={key} to={toDay(key)} aria-current={key === selected ? "date" : undefined}
          className={key === today ? "today" : undefined} aria-label={`${formatDate(key)}${labels.length ? `・${labels.map(label => legend[label]).join("・")}` : ""}`}>
          <span>{day.day}</span><span className="day-dots" aria-hidden="true">{labels.map(label => <i key={label} className={`cal-${label}`} />)}</span>
        </Link>;
      })}
    </div>
  </div>;
}

function entryTimeText(item: MonthEntry, isList: boolean) {
  if (item.allDay) {
    const lastDay = item.end ? dateKey(localDate(item.end).minus({ days: 1 })) : item.start;
    if (!isList) return lastDay === item.start ? "終日" : localDate(item.start).toFormat("M/d") + " 〜 " + localDate(lastDay).toFormat("M/d");
    return lastDay > item.start ? `${formatDate(item.start)}〜${formatDate(lastDay)}` : formatDate(item.start);
  }
  const startDay = dateKey(instant(item.start));
  const startTime = formatTime(item.start);
  const endTime = item.end ? formatTime(item.end) : "";
  const range = endTime && endTime !== startTime ? `${startTime}〜${endTime}` : startTime;
  return isList ? `${formatDate(startDay)} ${range}` : range;
}

function AddMenu({ base, selected, back }: { base: string; selected: string; back: string }) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const close = () => {
      if (detailsRef.current?.open) detailsRef.current.open = false;
    };
    const onPointerDown = (event: PointerEvent) => {
      if (detailsRef.current?.open && !detailsRef.current.contains(event.target as Node)) close();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (detailsRef.current?.open && !detailsRef.current.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && detailsRef.current?.open) {
        event.preventDefault();
        close();
        summaryRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  const params = `?${new URLSearchParams({ date: selected, back })}`;
  return <details ref={detailsRef} className="add-menu">
    <summary ref={summaryRef} className="button primary">
      <Plus size={17} aria-hidden="true" />追加<ChevronDown size={15} aria-hidden="true" className="add-menu-caret" />
    </summary>
    <nav className="add-menu-panel" aria-label="追加する項目">
      <Link to={`${base}/polls/new${params}`} onClick={() => { if (detailsRef.current) detailsRef.current.open = false; }}>
        <ListChecks size={18} aria-hidden="true" />
        <span><strong>日程調整を作成</strong><small>候補日を出して回答を集める</small></span>
      </Link>
      <Link to={`${base}/events/new${params}`} onClick={() => { if (detailsRef.current) detailsRef.current.open = false; }}>
        <CalendarRange size={18} aria-hidden="true" />
        <span><strong>イベントを登録</strong><small>展示や会期をカレンダーに載せる</small></span>
      </Link>
    </nav>
  </details>;
}

export default function Calendar({ loaderData }: Route.ComponentProps) {
  const { snapshot, circleId, selected, today, filters, view } = loaderData;
  const [large, setLarge] = useState(false);
  const { pathname, search } = useLocation();
  const submit = useSubmit();
  const locationKey = `${pathname}${search}`;
  const [syncedLocation, setSyncedLocation] = useState(locationKey);
  const [selectedKinds, setSelectedKinds] = useState<CalendarType[]>(filters);
  const [filterOpen, setFilterOpen] = useState(false);
  if (syncedLocation !== locationKey) {
    setSyncedLocation(locationKey);
    setSelectedKinds(filters);
  }
  useEffect(() => {
    const media = matchMedia(desktopCalendarQuery);
    const update = () => setLarge(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const base = `/c/${circleId}`;
  const day = localDate(selected);
  const entries = calendarItems(snapshot, base).filter(item => filters.includes(item.type));
  const to = (date: string, nextView: string = view) => {
    const query = new URLSearchParams({ date, view: nextView, filter: "1" });
    for (const category of filters) query.append("kind", category);
    return `${base}?${query}`;
  };
  const monthTitle = day.toFormat("yyyy年M月");
  const selectedEvents = entries.filter(item => occursOn(item, selected)).sort(compareEntries);
  const listEvents = entries.filter(item => {
    const month = day.startOf("month");
    const startDate = item.allDay ? item.start : dateKey(instant(item.start));
    return (startDate >= dateKey(month) && startDate < dateKey(month.plus({ months: 1 }))) || occursOn(item, dateKey(month));
  }).sort(compareEntries);
  const groups = view === "list" ? [{ title: "", items: listEvents }] : [
    { title: "予定・締切", items: selectedEvents.filter(item => !item.allDay) },
    { title: "イベント・会期", items: selectedEvents.filter(item => item.allDay) },
  ];
  const count = view === "list" ? listEvents.length : selectedEvents.length;
  const back = pathname + search;
  const isFiltered = filters.length < categories.length;
  const periods: MonthEntry[] = [];
  const foreground: MonthEntry[] = [];
  for (const entry of entries) {
    const long = entry.allDay && entry.end && localDate(entry.end).diff(localDate(entry.start), "days").days >= 7;
    (long ? periods : foreground).push(entry);
  }
  const native = <NativeMonth selected={selected} today={today} entries={foreground} toDay={to} />;
  return <div className="stack workspace-page calendar-page">
    <header className="calendar-header">
      <div className="calendar-header-left">
        <h1>カレンダー</h1>
        {selected !== today && <Link className="today-link" to={to(today)}>今日に戻る</Link>}
        <div className="month-nav">
          <Link className="icon-button ghost-button" to={to(dateKey(day.minus({ months: 1 })))} aria-label="前の月"><ChevronLeft size={18} /></Link>
          <span className="month-label"><span className="month-year">{day.toFormat("yyyy")}</span><strong>{day.toFormat("M月")}</strong></span>
          <Link className="icon-button ghost-button" to={to(dateKey(day.plus({ months: 1 })))} aria-label="次の月"><ChevronRight size={18} /></Link>
        </div>
      </div>
      <div className="calendar-header-right">
        <button type="button" className="button ghost-button compact-button filter-toggle" aria-expanded={filterOpen}
          aria-label={isFiltered ? `絞り込み（${filters.length}/${categories.length}）` : "絞り込み"}
          data-active={isFiltered || undefined} onClick={() => setFilterOpen(open => !open)}>
          <SlidersHorizontal size={16} aria-hidden="true" />
          <span>{isFiltered ? `絞り込み (${filters.length})` : "絞り込み"}</span>
        </button>
        <nav className="view-toggle" aria-label="表示形式">
          <Link to={to(selected, "month")} aria-current={view === "month" ? "true" : undefined}>月</Link>
          <Link to={to(selected, "list")} aria-current={view === "list" ? "true" : undefined}><List size={16} aria-hidden="true" /><span>一覧</span></Link>
        </nav>
        <AddMenu base={base} selected={selected} back={back} />
      </div>
    </header>
    <Form method="get" className="calendar-filter" data-open={filterOpen || undefined} onSubmit={() => setFilterOpen(false)}>
      <input type="hidden" name="date" value={selected} /><input type="hidden" name="view" value={view} /><input type="hidden" name="filter" value="1" />
      <fieldset><legend className="sr-only">表示する予定</legend>
        {categories.map(type => <label key={type} className="filter-chip">
          <input type="checkbox" name="kind" value={type} checked={selectedKinds.includes(type)}
            onChange={event => {
              const { checked, form } = event.currentTarget;
              const next = checked ? categories.filter(item => item === type || selectedKinds.includes(item))
                : selectedKinds.filter(item => item !== type);
              setSelectedKinds(next);
              if (form) {
                const params = new URLSearchParams({ date: selected, view, filter: "1" });
                for (const kind of next) params.append("kind", kind);
                void submit(params, { method: "get", replace: true });
              }
            }} />
          <span className={`legend-dot cal-${type}`} aria-hidden="true" /><span>{legend[type]}</span>
        </label>)}
      </fieldset>
      <noscript><button className="button secondary compact-button" type="submit">適用</button></noscript>
    </Form>
    {isFiltered && <div className="filter-summary">
      <span>{categories.filter(kind => !filters.includes(kind)).map(kind => legend[kind]).join("、")}を非表示中</span>
      <Link to={base + "?" + new URLSearchParams({ date: selected, view })}>すべて表示</Link>
    </div>}
    <div className={view === "list" ? "calendar-layout list-only" : "calendar-layout"}>
      {view === "month" && <section className="calendar-panel" aria-label={`${monthTitle}のカレンダー`}>
        {periods.length > 0 && <details className="month-periods" open={large && periods.length <= 3}>
          <summary>長期イベント（7日以上） {periods.length}件</summary>
          {periods.map(entry => <Link key={entry.id} to={entry.href + "?" + new URLSearchParams({ back })}>
            <span>{localDate(entry.start).toFormat("M/d")} 〜 {localDate(entry.end!).minus({ days: 1 }).toFormat("M/d")}</span>
            <strong title={entry.title}>{entry.title}</strong>
          </Link>)}
        </details>}
        {large ? <Suspense fallback={native}><MonthCalendar date={selected} entries={foreground} toDay={to} back={back} /></Suspense> : native}
      </section>}
      <section className="day-panel">
        <div className="section-heading"><h2>{view === "list" ? `${monthTitle}の予定` : formatDate(selected)}</h2><span className="muted">{count}件</span></div>
        {groups.map(({ title, items }) => items.length > 0 && <div className="agenda-group" key={title}>
          {title && <h3>{title}<span>{items.length}件</span></h3>}
          <ul className="item-list">
            {items.map(item => <li key={item.id}>
              <Link to={`${item.href}?${new URLSearchParams({ back })}`} className={`row-link cal-${item.type}`}>
                <div className="row-body">
                  <div className="row-meta">
                    <i className={"legend-dot cal-" + item.type} aria-hidden="true" />
                    <span className="entry-time">{entryTimeText(item, view === "list")}</span>
                    {(!title || !item.allDay) && <span className="entry-kind">{legend[item.type]}</span>}
                  </div>
                  <strong>{item.title}</strong>
                </div>
                <ChevronRight size={16} aria-hidden="true" className="row-chevron" />
              </Link>
            </li>)}
          </ul>
        </div>)}
        {!count && <p className="empty">{isFiltered ? "条件に合う予定はありません。" : "予定はありません。"}</p>}
      </section>
    </div>
  </div>;
}
