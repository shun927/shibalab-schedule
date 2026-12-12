import { adminRole, asMember, changed, DatabaseError, dbNow, runQuery } from "./db.server";
import type { Actor } from "./db.server";

export async function submitFeedback(db: D1Database, actor: Actor, circle: string, text: string) {
  const body = text.trim();
  if (!body || body.length > 2000 || body.includes("\0")) throw new DatabaseError("invalid_data", 400);
  const result = await runQuery(asMember(db, actor, circle, `insert into feedback (circle_id, user_id, body, created_at)
    select circle_id, user_id, ?, ${dbNow} from actor
    where (select count(*) from feedback f where f.circle_id = actor.circle_id
      and f.user_id = actor.user_id and f.created_at > ${dbNow} - 3600000) < 5`, body).run());
  changed(result, "feedback_limit", 429);
}

export async function listFeedback(db: D1Database, actor: Actor, circle: string, before: number) {
  const { results } = await runQuery(asMember(db, actor, circle, `select f.id, f.body, f.created_at, m.display_name
    from actor join feedback f on f.circle_id = actor.circle_id
    join memberships m on m.circle_id = f.circle_id and m.user_id = f.user_id
    where ${adminRole} and f.id < ? order by f.id desc limit 21`, before)
    .all<{ id: number; body: string; created_at: number; display_name: string }>());
  return { items: results.slice(0, 20), next: results.length > 20 ? results[19].id : null };
}
