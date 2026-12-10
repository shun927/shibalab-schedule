import dayGridPlugin from "@fullcalendar/daygrid";
import jaLocale from "@fullcalendar/core/locales/ja";
import luxonPlugin from "@fullcalendar/luxon3";
import FullCalendar from "@fullcalendar/react";
import { DateTime } from "luxon";
import type { KeyboardEvent, MouseEvent } from "react";
import { useNavigate } from "react-router";
import type { MonthEntry } from "../routes/calendar";
import { dateKey, localDate, zone } from "../lib/schedule";

function cellDateKey(date: Date) {
  return dateKey(DateTime.fromJSDate(date, { zone }));
}

export default function MonthCalendar({ date, entries, toDay, back }: {
  date: string; entries: MonthEntry[]; toDay: (date: string) => string; back: string;
}) {
  const navigate = useNavigate();
  const kindLabels = { activity: "確定予定", event: "イベント・会期", candidate: "調整候補", deadline: "締切" };
  return <div onClick={event => {
    const target = event.target as HTMLElement;
    if (target.closest("a, button, .fc-event, .fc-more-link, .fc-popover")) return;
    const cell = target.closest<HTMLElement>("[data-date]");
    const cellDate = cell?.dataset.date;
    if (cellDate) void navigate(toDay(cellDate));
  }}>
    <FullCalendar key={date.slice(0, 7)} plugins={[dayGridPlugin, luxonPlugin]} locale={jaLocale}
      timeZone={zone} initialDate={date} initialView="dayGridMonth" headerToolbar={false} fixedWeekCount={false}
      firstDay={1} height="auto" dayMaxEvents={2} showNonCurrentDates={false} displayEventTime={false} nextDayThreshold="01:00:00"
      events={entries.map(({ id, title, start, end, type, allDay, href }) => ({
        id, title, start, end: allDay ? end : (end ?? start), allDay, extendedProps: { kindLabel: kindLabels[type] },
        url: `${href}?${new URLSearchParams({ back })}`, classNames: [`cal-${type}`],
      }))}
      eventDidMount={info => {
        const label = info.event.extendedProps.kindLabel as string | undefined;
        info.el.title = label ? `${label}：${info.event.title}` : info.event.title;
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
