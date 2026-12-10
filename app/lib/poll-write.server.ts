import { asMember, changed, DatabaseError, dayMs, dbNow, guardedBatch, manages, runQuery, slotsInEventWindow, slotTimesCte } from "./db.server";
import type { Actor } from "./db.server";
import { enqueueActivitySyncJobsSql } from "./jobs.server";
import type { SlotInput } from "./schedule";

type PollInput = { title: string; description: string; deadline: string; event_id: string | null; initial_state: "draft" | "open" };
type ManagementResult = { state: string; activity_id?: string | null; outside_event_window?: number; deadline_past?: number };
export type PollAction = "open" | "finalize" | "share" | "unshare" | "close" | "cancel" | "invalidate_guest";

const guardedTarget = "(select target_id from write_guards where id = ?)";
const editable = "p.state in ('draft', 'open')";
const shareLifetime = 7 * dayMs;
const proposedSlots = slotTimesCte(`(select json_extract(value, '$.start') starts_at,
  json_extract(value, '$.end') ends_at from json_each(?))`);
const selectedSlot = `, selected_slot as (select poll_id, starts_at, ends_at from poll_slots
  where id = ? and retired_at is null and starts_at > ${dbNow})${slotTimesCte("selected_slot")}`;
const openingSlots = `, opening_slots as (select poll_id, starts_at, ends_at from poll_slots
  where poll_id = ? and retired_at is null)${slotTimesCte("opening_slots")}`;

function participants(db: D1Database, guard: string, circle: string) {
  return db.prepare(`insert into poll_participants (circle_id, poll_id, user_id)
    select m.circle_id, g.target_id, m.user_id from write_guards g cross join memberships m
    where g.id = ? and m.circle_id = ? and m.status = 'active' on conflict(poll_id, user_id) do nothing`).bind(guard, circle);
}

export async function savePoll(db: D1Database, actor: Actor, circle: string, existing: string | null,
  version: number | null, input: PollInput, slots: SlotInput[]) {
  const id = existing ?? crypto.randomUUID();
  const deadline = Date.parse(input.deadline);
  const newSlots = slots.map(slot => ({ id: crypto.randomUUID(), start: Date.parse(slot.starts_at), end: Date.parse(slot.ends_at) }));
  if (!Number.isFinite(deadline) || slots.length < 1 || slots.length > 30
    || newSlots.some(slot => !Number.isFinite(slot.start) || !Number.isFinite(slot.end) || slot.start <= deadline || slot.end <= slot.start)
    || new Set(newSlots.map(slot => `${slot.start}-${slot.end}`)).size !== slots.length) {
    throw new DatabaseError("invalid_slots", 400);
  }
  const json = JSON.stringify(newSlots);
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle, `${proposedSlots}
    insert into write_guards select ?, ? from actor where ? > ${dbNow} and ${slotsInEventWindow("?")}
    ${existing ? `and exists (select 1 from polls p where p.id = ? and p.circle_id = actor.circle_id
       and ${manages("p.created_by")} and ${editable} and p.version = ?)` : ""}`,
  json, guard, id, deadline, input.event_id, input.event_id, ...(existing ? [id, version] : [])), guard => {
    const write = existing ? [
      db.prepare(`update poll_share_links set expires_at = ? where revoked_at is null and expires_at > ${dbNow}
        and poll_id = (select id from polls where id = ${guardedTarget} and deadline <> ?)`)
        .bind(deadline + shareLifetime, guard, deadline),
      db.prepare(`update polls set event_id = ?, title = ?, description = ?, deadline = ?, version = version + 1
        where id = ${guardedTarget}`).bind(input.event_id, input.title, input.description, deadline, guard),
      db.prepare(`update poll_slots as s set retired_at = ${dbNow} where s.poll_id = ${guardedTarget} and s.retired_at is null
        and not exists (select 1 from json_each(?) slot where json_extract(slot.value, '$.start') = s.starts_at
          and json_extract(slot.value, '$.end') = s.ends_at)`).bind(guard, json),
    ] : [
      db.prepare(`insert into polls (id, circle_id, created_by, event_id, title, description, deadline, state, published_at)
        select target_id, ?, ?, ?, ?, ?, ?, ?, case when ? = 'open' then ${dbNow} end from write_guards where id = ?`)
        .bind(circle, actor.id, input.event_id, input.title, input.description, deadline, input.initial_state, input.initial_state, guard),
      participants(db, guard, circle),
    ];
    return [...write, db.prepare(`insert into poll_slots (id, poll_id, starts_at, ends_at)
      select json_extract(slot.value, '$.id'), g.target_id, json_extract(slot.value, '$.start'), json_extract(slot.value, '$.end')
      from write_guards g cross join json_each(?) slot where g.id = ?
      on conflict(poll_id, starts_at, ends_at) where retired_at is null do nothing`).bind(json, guard)];
  });
  if (result.meta.changes) return id;
  if (existing) {
    const item = await runQuery(asMember(db, actor, circle, `select p.state, p.version from actor join polls p on p.circle_id = actor.circle_id
      where p.id = ? and ${manages("p.created_by")}`, id).first<{ state: string; version: number }>());
    if (!item) throw new DatabaseError("forbidden", 403);
    if (!["draft", "open"].includes(item.state) || item.version !== version) throw new DatabaseError("poll_changed", 409);
  }
  if (deadline <= Date.now()) throw new DatabaseError("invalid_slots", 400);
  throw new DatabaseError(input.event_id ? "outside_event_window" : "forbidden", input.event_id ? 400 : 403);
}

export async function managePoll(db: D1Database, actor: Actor, circle: string, poll: string, action: PollAction, value: string | null) {
  const activity = crypto.randomUUID();
  const accepts = `p.state = 'open' and p.deadline > ${dbNow}`;
  const eventWindow = slotsInEventWindow("p.event_id");
  const eligible: Record<PollAction, string> = {
    finalize: `p.state in ('open', 'closed') and exists (select 1 from selected_slot s where s.poll_id = p.id)`,
    open: `p.state = 'draft' and p.deadline > ${dbNow} and exists (select 1 from opening_slots s where s.poll_id = p.id)`,
    close: "p.state = 'open'",
    cancel: "p.state in ('draft', 'open', 'closed')",
    share: accepts,
    unshare: "1 = 1",
    invalidate_guest: `exists (select 1 from poll_respondents r where r.poll_id = p.id and r.id = ?
      and r.user_id is null and r.invalidated_at is null)`,
  };
  const finalizing = action === "finalize";
  const opening = action === "open";
  const checksEvent = finalizing || opening;
  const slotCte = finalizing ? selectedSlot : opening ? openingSlots : "";
  const [result, diagnostic] = await guardedBatch(db, guard => asMember(db, actor, circle, `${slotCte}
    insert into write_guards
    select ?, p.id from actor join polls p on p.circle_id = actor.circle_id
    where p.id = ? and ${manages("p.created_by")} and ${eligible[action]}${checksEvent ? ` and ${eventWindow}` : ""}`,
  ...(finalizing ? [value] : opening ? [poll] : []), guard, poll, ...(action === "invalidate_guest" ? [value] : [])), guard => {
    const statements: D1PreparedStatement[] = [];
    if (finalizing) {
      // Diagnose a rejected confirmation against the same event snapshot as the write guard.
      statements.push(asMember(db, actor, circle, `${selectedSlot}
        select p.state, (${eligible.finalize} and not ${eventWindow}) outside_event_window,
          (select a.id from activities a where a.poll_id = p.id and a.slot_id = ?) activity_id
        from actor join polls p on p.circle_id = actor.circle_id
        where p.id = ? and ${manages("p.created_by")} and not exists (select 1 from write_guards where id = ?)`,
      value, value, poll, guard));
      statements.push(db.prepare(`insert into activities (id, circle_id, poll_id, slot_id, event_id, title, venue, starts_at, ends_at)
        select ?, p.circle_id, p.id, s.id, p.event_id, p.title, coalesce(e.venue, ''), s.starts_at, s.ends_at
        from polls p join poll_slots s on s.poll_id = p.id left join events e on e.id = p.event_id
        where p.id = ${guardedTarget} and s.id = ?`).bind(activity, guard, value));
      statements.push(enqueueActivitySyncJobsSql(db, circle, activity, guard));
    } else if (opening) {
      statements.push(asMember(db, actor, circle, `${openingSlots}
        select p.state, (p.state = 'draft' and p.deadline <= ${dbNow}) deadline_past,
          (${eligible.open} and not ${eventWindow}) outside_event_window
        from actor join polls p on p.circle_id = actor.circle_id
        where p.id = ? and ${manages("p.created_by")} and not exists (select 1 from write_guards where id = ?)`,
      poll, poll, guard));
    }
    const states: Partial<Record<PollAction, string>> = { finalize: "finalized", open: "open", close: "closed", cancel: "cancelled" };
    if (states[action]) {
      const update = action === "open" ? `, published_at = ${dbNow}` : action === "cancel" ? `, cancelled_at = ${dbNow}` : "";
      statements.push(db.prepare(`update polls set state = ?, version = version + 1${update} where id = ${guardedTarget}`)
        .bind(states[action], guard));
    }
    if (action === "open") statements.push(participants(db, guard, circle));
    if (action === "share" || action === "unshare" || action === "cancel") {
      statements.push(db.prepare(`update poll_share_links set revoked_at = ${dbNow}
        where poll_id = ${guardedTarget} and revoked_at is null`).bind(guard));
    }
    if (action === "share") {
      statements.push(db.prepare(`insert into poll_share_links (token_hash, poll_id, expires_at)
        select ?, id, deadline + ? from polls where id = ${guardedTarget}`).bind(value, shareLifetime, guard));
    }
    if (action === "close" || action === "cancel" || action === "finalize") {
      statements.push(db.prepare(`delete from poll_availability where poll_id = ${guardedTarget}`).bind(guard));
    }
    if (action === "invalidate_guest") {
      statements.push(db.prepare(`update poll_respondents set invalidated_at = ${dbNow}, guest_name = null
        where poll_id = ${guardedTarget} and id = ?`).bind(guard, value));
      statements.push(db.prepare(`delete from votes where poll_id = ${guardedTarget} and respondent_id = ?`).bind(guard, value));
    }
    statements.push(db.prepare(`insert into audit_logs (circle_id, actor_id, operation, target_id)
      select ?, ?, ?, target_id from write_guards where id = ?`).bind(circle, actor.id, `poll_${action}`, guard));
    return statements;
  });
  if (result.meta.changes) return finalizing ? activity : null;

  const item = checksEvent
    ? diagnostic.results[0] as ManagementResult | undefined
    : await runQuery(asMember(db, actor, circle, `select p.state from actor join polls p on p.circle_id = actor.circle_id
      where p.id = ? and ${manages("p.created_by")}`, poll).first<ManagementResult>());
  if (finalizing && item) {
    if (item.activity_id) return item.activity_id;
    if (item.outside_event_window) throw new DatabaseError("outside_event_window", 400);
    if (["open", "closed"].includes(item.state)) throw new DatabaseError("invalid_slots", 400);
  }
  if (opening && item) {
    if (item.deadline_past) throw new DatabaseError("invalid_slots", 400);
    if (item.outside_event_window) throw new DatabaseError("outside_event_window", 400);
    if (item.state === "draft") throw new DatabaseError("invalid_slots", 400);
  }
  if (item && action === "invalidate_guest") throw new DatabaseError("response_unavailable", 409);
  changed(result, item ? "poll_closed" : "forbidden", item ? 409 : 403);
  return null;
}
