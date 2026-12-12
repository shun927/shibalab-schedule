import { dayMs, dbNow, runQuery } from "./db.server";

export async function expireRecords(db: D1Database, options: { guests?: boolean } = {}) {
  const includeGuests = options.guests ?? true;
  const statements = [
    db.prepare(`delete from sessions where token_hash in (
      select token_hash from sessions where expires_at <= ${dbNow} order by expires_at limit 500)`),
    ...(includeGuests ? [db.prepare(`delete from poll_respondents where id in (
      select r.id from poll_respondents r
      where r.user_id is null and r.poll_id in (
        select p.id from polls p left join activities a on a.poll_id = p.id
        where exists (select 1 from poll_respondents g where g.poll_id = p.id and g.user_id is null)
          and coalesce(a.cancelled_at, a.ends_at, p.cancelled_at,
            (select max(s.ends_at) from poll_slots s where s.poll_id = p.id and s.retired_at is null), p.deadline)
            <= ${dbNow} - ?
      ) limit 500)`).bind(90 * dayMs)] : []),
  ];
  const [sessions, guests] = await runQuery(db.batch(statements));
  return { sessions: sessions.meta.changes, guestResponses: guests?.meta.changes ?? 0 };
}

export async function expireP1Records(db: D1Database) {
  const [imports, oauthFlows, jobs, availability, feedback, discordCodes, discordInteractions] = await runQuery(db.batch([
    db.prepare(`delete from event_imports where id in (
      select id from event_imports where expires_at <= ${dbNow} order by expires_at limit 500)`),
    db.prepare(`delete from calendar_oauth_flows where state_hash in (
      select state_hash from calendar_oauth_flows where expires_at <= ${dbNow} order by expires_at limit 500)`),
    db.prepare(`delete from jobs where id in (
      select id from jobs where state in ('done', 'dead') and updated_at <= ${dbNow} - ? order by updated_at limit 500)`).bind(7 * dayMs),
    db.prepare(`delete from poll_availability where poll_id in (
      select id from polls where state in ('closed', 'finalized', 'cancelled') or deadline <= ${dbNow})`),
    db.prepare(`delete from feedback where id in (
      select id from feedback where created_at <= ${dbNow} - ? order by created_at limit 500)`).bind(180 * dayMs),
    db.prepare(`delete from discord_link_codes where code_hash in (
      select code_hash from discord_link_codes where expires_at <= ${dbNow} order by expires_at limit 500)`),
    // Signatures older than 5 minutes are rejected, so a day of interaction IDs covers every replay window.
    db.prepare(`delete from discord_interactions where id in (
      select id from discord_interactions where received_at <= ${dbNow} - ? order by received_at limit 500)`).bind(dayMs),
  ]));
  return {
    feedback: feedback.meta.changes,
    eventImports: imports.meta.changes,
    oauthFlows: oauthFlows.meta.changes,
    jobs: jobs.meta.changes,
    availability: availability.meta.changes,
    discordLinkCodes: discordCodes.meta.changes,
    discordInteractions: discordInteractions.meta.changes,
  };
}
