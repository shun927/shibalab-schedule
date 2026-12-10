import { data, Link } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/activity";
import { ConfirmDialog, Feedback, PageTitle, StatusMessage } from "../components/common";
import { DateTimeFields } from "../components/date-time";
import { Form } from "../components/form";
import { membership } from "../lib/access.server";
import { getActivity, updateActivity } from "../lib/activities.server";
import { calendarBack, dateTimeFormValue, ids, requiredInstant } from "../lib/forms";
import { listPendingJobsForActivity, runJob } from "../lib/jobs.server";
import { actionError, readForm } from "../lib/request.server";
import { formatSlot, googleCalendarUrl, timeInput } from "../lib/schedule";
import type { ActivityAttendee } from "../lib/schedule";

const savedMessages = {
  attendance: "出欠を保存しました。",
  move: "日時を変更しました。",
  cancel: "予定を中止しました。",
} as const;

const syncStatusLabels = {
  synced: "同期済み",
  pending: "同期待ち",
  failed: "一時エラー（自動で再試行します）",
  needs_reauth: "再接続が必要",
} as const;

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  if (!ids.safeParse(params.activityId).success) throw new Response(null, { status: 404 });
  const item = await getActivity(state.env.DB, actor, circle.id, params.activityId);
  if (!item) throw new Response(null, { status: 404 });
  const base = `/c/${circle.id}`;
  return { item, base, back: calendarBack(new URL(request.url).searchParams.get("back"), base) };
}

export async function action({ context, params }: Route.ActionArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const form = await readForm(state);
  try {
    const activityId = ids.parse(params.activityId);
    const intent = z.enum(["attendance", "move", "cancel"]).parse(form.get("intent"));
    const values = Object.fromEntries(form);
    const input = intent === "attendance" ? { kind: intent, attendance: z.enum(["going", "not_going"]).parse(form.get("attendance")) } as const
      : intent === "move" ? { kind: intent, start: requiredInstant.parse(dateTimeFormValue(values, "starts_at")),
        end: requiredInstant.parse(dateTimeFormValue(values, "ends_at")) } as const : { kind: intent } as const;
    await updateActivity(state.env.DB, actor, circle.id, activityId, input);
    state.waitUntil((async () => {
      const jobIds = await listPendingJobsForActivity(state.env.DB, activityId);
      for (const jobId of jobIds) await runJob(state.env, jobId);
    })());
    return data({ saved: savedMessages[intent], error: undefined });
  } catch (error) { return actionError(error); }
}

function AttendeeGroup({ label, members }: { label: string; members: ActivityAttendee[] }) {
  return <div><dt>{label} {members.length}人</dt>
    <dd>{members.length ? members.map(member => member.display_name).join("、") : "なし"}</dd></div>;
}

export default function Activity({ loaderData: { item, base, back }, actionData }: Route.ComponentProps) {
  const attendees = item.attendees ?? [];
  const going = attendees.filter(member => member.attendance === "going");
  const notGoing = attendees.filter(member => member.attendance === "not_going");
  const unanswered = attendees.filter(member => member.attendance === null);
  const syncLabel = item.my_sync_status ? syncStatusLabels[item.my_sync_status] : null;

  return <div className="workspace-page stack narrow-page">
    <PageTitle title={item.title}><Link to={back} className="button secondary compact-button">カレンダーへ</Link></PageTitle>
    <Feedback message={actionData?.error} />
    <StatusMessage message={actionData && "saved" in actionData ? actionData.saved : undefined} />
    <section className="panel form-panel stack compact">
      <div className="actions">
        <span className={`tag cal-${item.cancelled_at ? "deadline" : "activity"}`}>{item.cancelled_at ? "中止" : "確定予定"}</span>
      </div>
      <dl className="detail-list">
        <div><dt>日時</dt><dd>{formatSlot(item)}<span className="tz-note">（日本時間）</span></dd></div>
        {item.venue && <div><dt>会場</dt><dd>{item.venue}</dd></div>}
        {syncLabel && <div>
          <dt>Google カレンダー</dt>
          <dd className="sync-status-line">
            <span>{syncLabel}</span>
            {item.my_sync_status === "needs_reauth" && <Link to={`${base}/settings`}>設定で再接続</Link>}
          </dd>
        </div>}
      </dl>
      <div className="actions">
        {!item.cancelled_at && !item.my_auto_sync && <a className="button primary" href={googleCalendarUrl(item)} rel="noreferrer" target="_blank">Google Calendar に追加</a>}
        <a className="button secondary" href={`${base}/activities/${item.id}/calendar.ics`}>ICS を出力</a>
        <Link className="button secondary" to={`${base}/polls/${item.poll_id}`}>元の日程調整</Link>
      </div>
    </section>
    <section className="panel form-panel stack compact" aria-labelledby="attendance-heading"><h2 id="attendance-heading">出欠</h2>
      {!item.cancelled_at && <Form method="post" className="actions">
        <input type="hidden" name="intent" value="attendance" />
        <button className="button secondary" aria-pressed={item.attendance === "going"} type="submit" name="attendance" value="going">参加</button>
        <button className="button secondary" aria-pressed={item.attendance === "not_going"} type="submit" name="attendance" value="not_going">不参加</button>
      </Form>}
      <dl className="detail-list attendee-list">
        <AttendeeGroup label="参加" members={going} />
        <AttendeeGroup label="不参加" members={notGoing} />
        <AttendeeGroup label="未回答" members={unanswered} />
      </dl>
    </section>
    {item.can_manage && !item.cancelled_at && <details className="panel disclosure manage-disclosure" open={Boolean(actionData?.error) || undefined}>
      <summary>確定予定を変更・中止</summary>
      <div className="disclosure-body stack">
        <Form method="post" className="stack compact"><div className="form-columns">
          <DateTimeFields name="starts_at" label="開始" defaultValue={timeInput(item.starts_at)} required />
          <DateTimeFields name="ends_at" label="終了" defaultValue={timeInput(item.ends_at)} required />
        </div><div className="actions">
          <button type="submit" className="button secondary" name="intent" value="move">日時を変更</button>
        </div></Form>
        <div className="danger-zone">
          <ConfirmDialog trigger="予定を中止" title="この予定を中止しますか？" confirm="中止する"
            description="中止した予定はカレンダーから外れ、元に戻せません。"
            triggerClassName="button danger" confirmClassName="button danger">
            <input type="hidden" name="intent" value="cancel" />
          </ConfirmDialog>
        </div>
      </div>
    </details>}
  </div>;
}
