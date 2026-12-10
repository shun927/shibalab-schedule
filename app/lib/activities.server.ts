import { asMember, changed, DatabaseError, dbNow, guardedBatch, isoOptional, isoTime, manages, runQuery, slotsInEventWindow, slotTimesCte } from "./db.server";
import type { Actor } from "./db.server";
import { enqueueGuardedActivitySyncJobsSql, enqueueMemberActivitySyncJobSql } from "./jobs.server";
import type { Activity, ActivityAttendee } from "./schedule";

type ActivityRow = Omit<Activity, "starts_at" | "ends_at" | "updated_at" | "cancelled_at" | "can_manage" | "attendees" | "my_auto_sync"> & {
  starts_at: number; ends_at: number; updated_at: number; cancelled_at: number | null; can_manage: number; my_auto_sync: number;
};
type ActivityAction = { kind: "attendance"; attendance: "going" | "not_going" }
  | { kind: "move"; start: string; end: string } | { kind: "cancel" };

const manageable = `from actor join activities a on a.circle_id = actor.circle_id join polls p on p.id = a.poll_id
  where a.id = ? and a.cancelled_at is null and ${manages("p.created_by")}`;

const proposedMove = slotTimesCte("(select ? starts_at, ? ends_at)");
const withinEvent = slotsInEventWindow("a.event_id", "a.circle_id");

export async function getActivity(db: D1Database, actor: Actor, circle: string, id: string) {
  const [activity, attendees] = await runQuery(db.batch([
    asMember(db, actor, circle, `select a.id, a.poll_id, a.event_id, a.title, a.venue, a.starts_at,
      a.ends_at, a.cancelled_at, a.updated_at, a.version, ${manages("p.created_by")} as can_manage,
      (select attendance from activity_attendees r where r.activity_id = a.id and r.user_id = actor.user_id) attendance,
      (select case when c.status = 'needs_reauth' then 'needs_reauth' else s.sync_status end
        from calendar_connections c left join calendar_syncs s on s.connection_id = c.id and s.activity_id = a.id
        where c.user_id = actor.user_id and c.sync_calendar_id is not null and c.sync_mode <> 'off') my_sync_status,
      exists (select 1 from calendar_connections c where c.user_id = actor.user_id
        and c.status = 'active' and c.sync_calendar_id is not null and c.sync_mode <> 'off') my_auto_sync
      from actor join activities a on a.circle_id = actor.circle_id join polls p on p.id = a.poll_id where a.id = ?`, id),
    asMember(db, actor, circle, `select m.user_id, m.display_name, r.attendance
      from actor join activities a on a.circle_id = actor.circle_id and a.id = ?
      join memberships m on m.circle_id = a.circle_id and m.status = 'active'
      left join activity_attendees r on r.activity_id = a.id and r.user_id = m.user_id
      order by m.display_name, m.user_id`, id),
  ]));
  const row = (activity.results as ActivityRow[])[0];
  if (!row) return null;
  const result: Activity = { ...row, starts_at: isoTime(row.starts_at), ends_at: isoTime(row.ends_at),
    updated_at: isoTime(row.updated_at), cancelled_at: isoOptional(row.cancelled_at), can_manage: !!row.can_manage,
    my_auto_sync: !!row.my_auto_sync, attendees: attendees.results as ActivityAttendee[] };
  return result;
}

export async function updateActivity(db: D1Database, actor: Actor, circle: string, id: string, action: ActivityAction) {
  if (action.kind === "attendance") {
    const [updated] = await runQuery(db.batch([
      asMember(db, actor, circle, `insert into activity_attendees (circle_id, activity_id, user_id, attendance)
        select a.circle_id, a.id, actor.user_id, ? from actor join activities a on a.circle_id = actor.circle_id
        where a.id = ? and a.cancelled_at is null on conflict(activity_id, user_id) do update set attendance = excluded.attendance`,
      action.attendance, id),
      enqueueMemberActivitySyncJobSql(db, circle, id, actor.id),
    ]));
    changed(updated);
    return;
  }
  if (action.kind === "move") {
    const start = Date.parse(action.start);
    const end = Date.parse(action.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new DatabaseError("invalid_data", 400);
    const results = await guardedBatch(db, guard => asMember(db, actor, circle, `${proposedMove}
      insert into write_guards select ?, a.id ${manageable} and ${withinEvent}`,
    start, end, guard, id), guard => [
      db.prepare(`update activities set starts_at = ?, ends_at = ?, updated_at = ${dbNow}, version = version + 1
        where id = (select target_id from write_guards where id = ?)`).bind(start, end, guard),
      enqueueGuardedActivitySyncJobsSql(db, circle, guard),
      audit(db, circle, actor, "activity_move", guard),
      // Distinguishes an event window failure from a missing permission when the guard was not created.
      asMember(db, actor, circle, `select a.event_id ${manageable}`, id),
    ]);
    if (!results[0].meta.changes) {
      const allowed = results[4].results as { event_id: string | null }[];
      if (allowed.length && allowed[0].event_id) throw new DatabaseError("outside_event_window", 400);
      throw new DatabaseError("forbidden", 403);
    }
    return;
  }
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle, `insert into write_guards
    select ?, a.id ${manageable}`, guard, id), guard => [
    db.prepare(`update activities set cancelled_at = ${dbNow}, updated_at = ${dbNow}, version = version + 1
      where id = (select target_id from write_guards where id = ?)`).bind(guard),
    enqueueGuardedActivitySyncJobsSql(db, circle, guard),
    audit(db, circle, actor, "activity_cancel", guard),
  ]);
  changed(result);
}

function audit(db: D1Database, circle: string, actor: Actor, operation: string, guard: string) {
  return db.prepare(`insert into audit_logs (circle_id, actor_id, operation, target_id)
    select ?, ?, ?, target_id from write_guards where id = ?`).bind(circle, actor.id, operation, guard);
}
