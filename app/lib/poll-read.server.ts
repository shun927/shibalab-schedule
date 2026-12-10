import { asMember, dbNow, isoTime, manages, runQuery } from "./db.server";
import type { Actor } from "./db.server";
import type { Answer, GuestPoll, Poll, PollDetail, Slot, Votes } from "./schedule";

type PollRow = Omit<Poll, "deadline" | "slots"> & { deadline: number };
type SlotRow = { id: string; starts_at: number; ends_at: number };
type CountRow = SlotRow & { yes: number; maybe: number; no: number; unanswered: number };
type AvailRow = { slot_id: string; free_count: number; checked_count: number; my_busy: number };
type DetailRow = PollRow & { can_manage: number; has_share: number; activity_id: string | null;
  member_total: number; member_answered: number; guest_count: number };
type VoteRow = { slot_id: string; answer: Answer };

const fields = "p.id, p.title, p.description, p.deadline, p.event_id, p.state, p.version";
const visible = `with_visible as (select p.* from actor join polls p on p.circle_id = actor.circle_id
  where p.id = ? and (p.published_at is not null or ${manages("p.created_by")}))`;
// Older ballots can have a respondent without a matching participant record.
const activeParticipants = `active_participants as (select m.user_id from with_visible p
  join memberships m on m.circle_id = p.circle_id where m.status = 'active' and m.user_id in (
    select t.user_id from poll_participants t where t.poll_id = p.id
    union select r.user_id from poll_respondents r where r.poll_id = p.id and r.user_id is not null and r.invalidated_at is null))`;

// Join all detail rows to the permission-filtered poll in the same D1 snapshot.
function detailStatement(db: D1Database, actor: Actor, circle: string, poll: string, sql: string) {
  return asMember(db, actor, circle, `, ${visible} ${sql}`, poll);
}

function slotTimes<T extends SlotRow>(slot: T): Omit<T, "starts_at" | "ends_at"> & Slot {
  return { ...slot, starts_at: isoTime(slot.starts_at), ends_at: isoTime(slot.ends_at) };
}

function votesBySlot(rows: VoteRow[]): Votes {
  return Object.fromEntries(rows.map(row => [row.slot_id, row.answer]));
}

export async function listPolls(db: D1Database, actor: Actor, circle: string) {
  const { results } = await runQuery(asMember(db, actor, circle, `select ${fields}
    from actor join polls p on p.circle_id = actor.circle_id
    where p.published_at is not null or ${manages("p.created_by")} order by p.deadline`).all<PollRow>());
  return results.map(row => ({ ...row, deadline: isoTime(row.deadline) }));
}

export async function pollDetail(db: D1Database, actor: Actor, circle: string, id: string): Promise<PollDetail | null> {
  const currentVote = `exists (select 1 from votes v join poll_slots s on s.id = v.slot_id
    where v.respondent_id = r.id and s.retired_at is null)`;
  const [poll, slots, votes, guests, avail] = await runQuery(db.batch([
    detailStatement(db, actor, circle, id, `, ${activeParticipants} select ${fields}, ${manages("p.created_by")} as can_manage,
      exists (select 1 from poll_share_links l where l.poll_id = p.id and l.revoked_at is null and l.expires_at > ${dbNow}) has_share,
      (select id from activities a where a.poll_id = p.id) activity_id,
      (select count(*) from active_participants) member_total,
      (select count(*) from active_participants t join poll_respondents r using (user_id)
        where r.poll_id = p.id and r.invalidated_at is null and ${currentVote}) member_answered,
      (select count(*) from poll_respondents r where r.poll_id = p.id and r.user_id is null and r.invalidated_at is null
        and ${currentVote}) guest_count from with_visible p cross join actor`),
    detailStatement(db, actor, circle, id, `, ${activeParticipants} select s.id, s.starts_at, s.ends_at,
      count(r.id) filter (where v.answer = 'yes') yes, count(r.id) filter (where v.answer = 'maybe') maybe,
      count(r.id) filter (where v.answer = 'no') no,
      (select count(*) from active_participants t where not exists (
          select 1 from votes own join poll_respondents response on response.id = own.respondent_id
          where own.slot_id = s.id and response.user_id = t.user_id and response.invalidated_at is null)) unanswered
      from with_visible p join poll_slots s on s.poll_id = p.id
      left join votes v on v.slot_id = s.id left join poll_respondents r on r.id = v.respondent_id and r.invalidated_at is null
        and (r.user_id is null or r.user_id in (select user_id from active_participants))
      where s.retired_at is null group by s.id order by yes desc, maybe desc, no, s.starts_at`),
    detailStatement(db, actor, circle, id, `select v.slot_id, v.answer from with_visible p cross join actor
      join poll_respondents r on r.poll_id = p.id and r.user_id = actor.user_id and r.invalidated_at is null
      join votes v on v.respondent_id = r.id join poll_slots s on s.id = v.slot_id and s.retired_at is null`),
    detailStatement(db, actor, circle, id, `select r.id, r.guest_name name from with_visible p cross join actor
      join poll_respondents r on r.poll_id = p.id and r.user_id is null and r.invalidated_at is null
      where ${manages("p.created_by")} order by r.guest_name`),
    detailStatement(db, actor, circle, id, `select pa.slot_id,
      count(*) filter (where pa.free = 1) free_count,
      count(*) checked_count,
      max(case when pa.user_id = actor.user_id and pa.free = 0 then 1 else 0 end) my_busy
      from with_visible p cross join actor
      join poll_availability pa on pa.poll_id = p.id
      join memberships m on m.circle_id = p.circle_id and m.user_id = pa.user_id and m.status = 'active'
      join calendar_preferences pref on pref.circle_id = p.circle_id and pref.user_id = pa.user_id and pref.share_availability = 1
      where p.state in ('draft', 'open')
      group by pa.slot_id`),
  ]));
  const row = poll.results[0] as DetailRow | undefined;
  if (!row) return null;
  const availMap = new Map((avail.results as AvailRow[]).map(item => [item.slot_id, item]));
  const maxChecked = Math.max(0, ...(avail.results as AvailRow[]).map(item => item.checked_count));
  return { ...row, deadline: isoTime(row.deadline), can_manage: !!row.can_manage, has_share: !!row.has_share,
    availability_checked: maxChecked,
    slots: (slots.results as CountRow[]).map(slot => {
      const stats = availMap.get(slot.id);
      const showAggregate = Boolean(stats && stats.checked_count >= 3);
      return {
        ...slotTimes(slot),
        free_count: showAggregate ? stats!.free_count : undefined,
        checked_count: showAggregate ? stats!.checked_count : undefined,
        my_busy: Boolean(stats?.my_busy),
      };
    }),
    my_votes: votesBySlot(votes.results as VoteRow[]),
    guest_respondents: guests.results as PollDetail["guest_respondents"] };
}

export async function guestPoll(db: D1Database, hash: string, edit: string | null): Promise<GuestPoll | null> {
  const link = `with linked as (select p.id, p.title, p.description, p.deadline, p.state
    from poll_share_links l join polls p on p.id = l.poll_id
    where l.token_hash = ? and l.revoked_at is null and l.expires_at > ${dbNow})`;
  const [poll, slots, votes] = await runQuery(db.batch([
    db.prepare(`${link} select p.title, p.description, p.deadline, p.state = 'open' and p.deadline > ${dbNow} accepting,
      r.guest_name name from linked p left join poll_respondents r on r.poll_id = p.id and r.edit_hash = ?
        and r.user_id is null and r.invalidated_at is null`).bind(hash, edit),
    db.prepare(`${link} select s.id, s.starts_at, s.ends_at from linked p join poll_slots s on s.poll_id = p.id
      where s.retired_at is null order by s.starts_at`).bind(hash),
    db.prepare(`${link} select v.slot_id, v.answer from linked p
      join poll_respondents r on r.poll_id = p.id and r.edit_hash = ? and r.user_id is null and r.invalidated_at is null
      join votes v on v.respondent_id = r.id join poll_slots s on s.id = v.slot_id and s.retired_at is null`).bind(hash, edit),
  ]));
  const row = poll.results[0] as { title: string; description: string; deadline: number; accepting: number; name: string | null } | undefined;
  if (!row) return null;
  return { ...row, deadline: isoTime(row.deadline), accepting: !!row.accepting,
    slots: (slots.results as SlotRow[]).map(slotTimes), votes: votesBySlot(votes.results as VoteRow[]) };
}

export async function guestMemberLink(db: D1Database, userId: string, hash: string) {
  const row = await runQuery(db.prepare(`
    select p.circle_id, p.id as poll_id, m.display_name
    from poll_share_links l
    join polls p on p.id = l.poll_id
    join memberships m on m.circle_id = p.circle_id and m.user_id = ? and m.status = 'active'
    where l.token_hash = ? and l.revoked_at is null and l.expires_at > ${dbNow}
      and (p.published_at is not null or p.created_by = m.user_id or m.role in ('owner', 'admin'))
  `).bind(userId, hash).first<{ circle_id: string; poll_id: string; display_name: string }>());
  return row ? { displayName: row.display_name, href: `/c/${row.circle_id}/polls/${row.poll_id}` } : null;
}
