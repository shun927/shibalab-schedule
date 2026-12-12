import dayGridPlugin from "@fullcalendar/daygrid";
import jaLocale from "@fullcalendar/core/locales/ja";
import luxonPlugin from "@fullcalendar/luxon3";
import FullCalendar from "@fullcalendar/react";
import { DateTime } from "luxon";
import { useRef } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useNavigate } from "react-router";
import type { MonthEntry } from "../routes/calendar";
import { dateKey, formatTime, instant, localDate, zone } from "../lib/schedule";

function cellDateKey(date: Date) {
  return dateKey(DateTime.fromJSDate(date, { zone }));
}

function dateRange({ start, end, allDay }: MonthEntry) {
  if (!end) return null;
  const first = allDay ? localDate(start) : instant(start);
  const until = allDay ? localDate(end) : instant(end);
  const last = until.minus({ milliseconds: 1 });
  if (first.hasSame(last, "day")) return null;
  return { from: first.toFormat("M/d"), to: last.toFormat("M/d") };
}

export default function MonthCalendar({ date, entries, toDay, back }: {
  date: string; entries: MonthEntry[]; toDay: (date: string) => string; back: string;
}) {
  const navigate = useNavigate();
  const kindLabels = { activity: "確定予定", event: "イベント・会期", candidate: "調整候補", deadline: "締切" };
  // Keep the first activity and deadline of each JST day ahead of repeats.
  const priority = { activity: 2, deadline: 3, candidate: 4, event: 5 };
  const first = new Map<string, MonthEntry>();
  for (const entry of entries) {
    if (entry.type !== "activity" && entry.type !== "deadline") continue;
    const key = entry.type + dateKey(instant(entry.start));
    const previous = first.get(key);
    if (!previous || entry.start < previous.start) first.set(key, entry);
  }
  const featured = new Set(first.values());
  // Ids the clicked "ほかN件" link hid, so its popover lists only those instead of repeating the visible ones.
  const hiddenIds = useRef(new Set<string>());
  return <div onClick={event => {
    const target = event.target as HTMLElement;
    if (target.closest("a, button, .fc-event, .fc-more-link, .fc-popover")) return;
    const cell = target.closest<HTMLElement>("[data-date]");
    const cellDate = cell?.dataset.date;
    if (cellDate) void navigate(toDay(cellDate));
  }}>
    <FullCalendar key={date.slice(0, 7)} plugins={[dayGridPlugin, luxonPlugin]} locale={jaLocale}
      timeZone={zone} initialDate={date} initialView="dayGridMonth" headerToolbar={false} fixedWeekCount={false}
      firstDay={1} height="auto" dayMaxEvents={3} eventOrder="priority,start,title" eventOrderStrict showNonCurrentDates={false} displayEventTime={false} nextDayThreshold="01:00:00"
      eventDisplay="block" moreLinkContent={({ num }) => "ほか" + num + "件"}
      moreLinkClick={({ hiddenSegs }) => {
        hiddenIds.current = new Set(hiddenSegs.map(seg => seg.event.id));
        return "popover";
      }}
      events={entries.map(entry => {
        const { id, title, start, end, type, allDay, href } = entry;
        const range = dateRange(entry);
        return {
          id, title, start, end: allDay ? end : (end ?? start), allDay,
          extendedProps: {
            priority: featured.has(entry) ? priority[type] - 2 : priority[type],
            kindLabel: kindLabels[type], type, range, time: allDay ? "" : formatTime(start),
          },
          url: href + "?" + new URLSearchParams({ back }),
          classNames: range ? ["cal-" + type, "spans-days"] : ["cal-" + type],
        };
      })}
      eventContent={({ event, isStart, isEnd }) => {
        const { type, time, range } = event.extendedProps as { type: MonthEntry["type"]; time: string; range: ReturnType<typeof dateRange> };
        // A band cut at a week break or by a full day names the date it really starts or ends on; the popover shows the whole span.
        return <span className="month-entry">
          {range && !isStart && <span className="range-edge">{range.from}〜</span>}
          <span className="month-entry-marker">
            <i className={"legend-dot cal-" + type} aria-hidden="true" />
            {type === "activity" && isStart && <time>{time}</time>}
          </span>
          <span className="month-entry-name">{event.title}</span>
          {range && !isEnd && <span className="range-edge">〜{range.to}</span>}
          {range && <span className="range-full">{range.from}〜{range.to}</span>}
        </span>;
      }}
      eventDidMount={info => {
        const { kindLabel, range, time } = info.event.extendedProps;
        const label = kindLabel + "：" + info.event.title;
        const span = range ? range.from + "〜" + range.to : "";
        info.el.title = [label, span, time].filter(Boolean).join(" ");
        info.el.setAttribute("aria-label", [label, span].filter(Boolean).join(" "));
        if (info.el.closest(".fc-popover") && !hiddenIds.current.has(info.event.id)) {
          info.el.closest<HTMLElement>(".fc-daygrid-event-harness")?.setAttribute("hidden", "");
        }
      }}
      dayCellClassNames={info => cellDateKey(info.date) === date ? ["selected-date"] : []}
      dayCellContent={info => {
        // FullCalendar already wraps this content in its own <a class="fc-daygrid-day-number">, so the date link is a role="link" span.
        const day = cellDateKey(info.date);
        const href = toDay(day);
        const follow = (event: MouseEvent | KeyboardEvent) => {
          event.preventDefault();
          if (event.ctrlKey || event.metaKey || event.shiftKey || ("button" in event && event.button === 1)) window.open(href, "_blank", "noopener");
          else void navigate(href);
        };
        return <span className="calendar-date" role="link" tabIndex={0} aria-current={day === date ? "date" : undefined}
          aria-label={localDate(day).toFormat("yyyy年M月d日 (ccc)")} onClick={follow}
          onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={event => { if (event.button === 1) follow(event); }}
          onKeyDown={event => { if (event.key === "Enter") follow(event); }}>{info.dayNumberText.replace(/日$/, "")}</span>;
      }}
      eventClick={info => {
        if (!info.event.url || info.jsEvent.ctrlKey || info.jsEvent.metaKey || info.jsEvent.shiftKey || info.jsEvent.altKey) return;
        info.jsEvent.preventDefault();
        void navigate(info.event.url);
      }} />
  </div>;
}
