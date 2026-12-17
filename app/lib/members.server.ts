import { activeSession, adminRole, asMember, changed, DatabaseError, dayMs, dbNow, guardedBatch, isoTime, runQuery } from "./db.server";
import type { Actor } from "./db.server";
import type { Membership } from "./request.server";

type Member = Omit<Membership, "id" | "name"> & { user_id: string };
type InviteRow = { code: string; expires_at: number; uses: number; max_uses: number };

export async function memberships(db: D1Database, actor: Actor) {
  const { results } = await runQuery(db.prepare(`select c.id, c.name, m.display_name, m.role, m.status
    from memberships m join circles c on c.id = m.circle_id
    where m.user_id = ? and exists (${activeSession}) order by c.name`)
    .bind(actor.id, actor.sessionHash, actor.id).all<Membership>());
  return results;
}

export async function activeMembership(db: D1Database, actor: Actor, circle: string) {
  return runQuery(asMember(db, actor, circle, `select c.id, c.name, m.display_name, m.role, m.status
    from actor join circles c on c.id = actor.circle_id
    join memberships m on m.circle_id = c.id and m.user_id = actor.user_id`).first<Membership>());
}

export async function listMembers(db: D1Database, actor: Actor, circle: string) {
  const [members, invites] = await runQuery(db.batch([
    asMember(db, actor, circle, `select m.user_id, m.display_name, m.role, m.status
      from actor join memberships m on m.circle_id = actor.circle_id where ${adminRole} order by m.display_name`),
    asMember(db, actor, circle, `select substr(i.token_hash, 1, 12) code, i.expires_at, i.uses, i.max_uses
      from actor join invites i on i.circle_id = actor.circle_id
      where ${adminRole} and i.revoked_at is null and i.expires_at > ${dbNow} order by i.expires_at`),
  ]));
  return { members: members.results as Member[],
    invites: (invites.results as InviteRow[]).map(invite => ({ ...invite, expires_at: isoTime(invite.expires_at) })) };
}

function auditInvite(db: D1Database, guard: string, who: string, operation: string, code: string) {
  return db.prepare(`insert into audit_logs (circle_id, actor_id, operation, target_id)
    select target_id, ?, ?, ? from write_guards where id = ?`).bind(who, operation, code, guard);
}

export async function createInvite(db: D1Database, actor: Actor, circle: string, hash: string, days: number, uses: number) {
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle,
    `insert into write_guards select ?, actor.circle_id from actor where ${adminRole}`, guard), guard => [
    db.prepare(`insert into invites (circle_id, token_hash, expires_at, max_uses)
      select target_id, ?, ${dbNow} + ?, ? from write_guards where id = ?`).bind(hash, days * dayMs, uses, guard),
    auditInvite(db, guard, actor.id, "invite_created", hash.slice(0, 12)),
  ]);
  changed(result);
}

export async function revokeInvite(db: D1Database, actor: Actor, circle: string, code: string) {
  // The guard exists only when the admin's circle has an unrevoked invite with this code.
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle,
    `insert into write_guards select ?, actor.circle_id from actor where ${adminRole} and exists (
      select 1 from invites i where i.circle_id = actor.circle_id and i.revoked_at is null and substr(i.token_hash, 1, 12) = ?)`,
    guard, code), guard => [
    db.prepare(`update invites set revoked_at = ${dbNow} where revoked_at is null and substr(token_hash, 1, 12) = ?
      and circle_id = (select target_id from write_guards where id = ?)`).bind(code, guard),
    auditInvite(db, guard, actor.id, "invite_revoked", code),
  ]);
  changed(result, "invalid_invite", 404);
}

export type InviteStatus =
  | { state: "open"; circleName: string }
  | { state: "member"; circleId: string; active: boolean };

/**
 * Read-only check for the invite page. It never consumes the token. Every unusable state returns null,
 * so the page cannot tell an expired, revoked, exhausted or unknown token apart.
 */
export async function inviteStatus(db: D1Database, actor: Actor, hash: string): Promise<InviteStatus | null> {
  const row = await runQuery(db.prepare(`select i.circle_id, c.name circle_name, m.status member_status, i.uses < i.max_uses open
    from invites i join circles c on c.id = i.circle_id
    left join memberships m on m.circle_id = i.circle_id and m.user_id = ?
    where i.token_hash = ? and i.revoked_at is null and i.expires_at > ${dbNow} and exists (${activeSession})`)
    .bind(actor.id, hash, actor.sessionHash, actor.id)
    .first<{ circle_id: string; circle_name: string; member_status: string | null; open: number }>());
  if (!row) return null;
  if (row.member_status !== null) return { state: "member", circleId: row.circle_id, active: row.member_status === "active" };
  return row.open ? { state: "open", circleName: row.circle_name } : null;
}

export async function acceptInvite(db: D1Database, actor: Actor, hash: string, name: string) {
  const results = await guardedBatch(db, guard => db.prepare(`insert into write_guards
    select ?, i.circle_id from invites i where i.token_hash = ? and i.revoked_at is null
      and i.expires_at > ${dbNow} and i.uses < i.max_uses and exists (${activeSession})
      and not exists (select 1 from memberships m where m.circle_id = i.circle_id and m.user_id = ?)`)
    .bind(guard, hash, actor.sessionHash, actor.id, actor.id), guard => [
    db.prepare(`insert into memberships (circle_id, user_id, display_name, status)
      select target_id, ?, ?, 'active' from write_guards where id = ?`).bind(actor.id, name, guard),
    db.prepare(`update invites set uses = uses + 1 where token_hash = ?
      and circle_id = (select target_id from write_guards where id = ?)`).bind(hash, guard),
    auditInvite(db, guard, actor.id, "invite_accepted", hash.slice(0, 12)),
    db.prepare(`select i.circle_id, m.status from invites i join memberships m on m.circle_id = i.circle_id
      where i.token_hash = ? and i.revoked_at is null and i.expires_at > ${dbNow}
        and m.user_id = ? and exists (${activeSession})`).bind(hash, actor.id, actor.sessionHash, actor.id),
  ]);
  const membership = results[4].results[0] as { circle_id: string; status: string } | undefined;
  if (!results[0].meta.changes && !membership) throw new DatabaseError("invalid_invite", 400);
  return membership?.status === "active" ? membership.circle_id : null;
}

export async function updateMember(db: D1Database, actor: Actor, circle: string, user: string,
  status: "active" | "suspended", role: "admin" | "member") {
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle,
    `insert into write_guards select ?, m.user_id from actor join memberships m on m.circle_id = actor.circle_id
      where m.user_id = ? and m.role <> 'owner' and (actor.role = 'owner' or
        (actor.role = 'admin' and m.role = 'member' and ? = 'member'))`, guard, user, role), guard => [
    db.prepare(`update memberships set status = ?, role = ? where circle_id = ?
      and user_id = (select target_id from write_guards where id = ?)`).bind(status, role, circle, guard),
    db.prepare(`insert into audit_logs (circle_id, actor_id, operation, target_id)
      select ?, ?, 'member_updated', target_id from write_guards where id = ?`).bind(circle, actor.id, guard),
  ]);
  changed(result);
}
