import { dbNow, runQuery } from "./db.server";
import { CalendarAuthError } from "./google-calendar.server";
import { runAvailabilityRefreshJob, runCalendarCleanupJob, runCalendarSyncJob } from "./calendar-sync.server";
import type { AvailabilityRefreshPayload, CalendarCleanupPayload, CalendarSyncPayload } from "./calendar-sync.server";

export type JobKind = "calendar_sync" | "calendar_cleanup" | "availability_refresh";

type JobRow = {
  id: string;
  kind: JobKind;
  dedupe_key: string;
  circle_id: string | null;
  payload: string;
  state: "pending" | "running" | "done" | "dead";
  dirty: number;
  attempts: number;
};

const leaseMs = 60_000;
const maxAttempts = 8;

/**
 * Returns a D1 statement to enqueue calendar_sync Outbox rows for all eligible connected members of a newly created activity
 * inside the SAME write_guards batch transaction.
 */
export function enqueueActivitySyncJobsSql(db: D1Database, circle: string, activityId: string, guard: string) {
  return db.prepare(`
    insert into jobs (id, kind, dedupe_key, circle_id, result_sink, payload, state, dirty, attempts, run_after, updated_at)
    select
      lower(hex(randomblob(16))),
      'calendar_sync',
      'calendar_sync:' || ? || ':' || c.id,
      ?,
      'none',
      json_object('activityId', ?, 'connectionId', c.id),
      'pending',
      0,
      0,
      ${dbNow},
      ${dbNow}
    from write_guards g
    join memberships m on m.circle_id = ? and m.status = 'active'
    join calendar_connections c on c.user_id = m.user_id and c.status = 'active'
      and c.sync_calendar_id is not null and c.sync_mode <> 'off'
    where g.id = ?
    on conflict(dedupe_key) do update set
      dirty = case when jobs.state = 'running' then 1 else 0 end,
      state = case when jobs.state = 'running' then 'running' else 'pending' end,
      attempts = case when jobs.state = 'dead' then 0 else jobs.attempts end,
      run_after = ${dbNow},
      updated_at = ${dbNow}
  `).bind(activityId, circle, activityId, circle, guard);
}

/**
 * Enqueues calendar_sync Outbox rows using the write_guards target_id (activity id) for move / cancel operations.
 */
export function enqueueGuardedActivitySyncJobsSql(db: D1Database, circle: string, guard: string) {
  return db.prepare(`
    insert into jobs (id, kind, dedupe_key, circle_id, result_sink, payload, state, dirty, attempts, run_after, updated_at)
    select
      lower(hex(randomblob(16))),
      'calendar_sync',
      'calendar_sync:' || g.target_id || ':' || c.id,
      ?,
      'none',
      json_object('activityId', g.target_id, 'connectionId', c.id),
      'pending',
      0,
      0,
      ${dbNow},
      ${dbNow}
    from write_guards g
    join memberships m on m.circle_id = ? and m.status = 'active'
    join calendar_connections c on c.user_id = m.user_id and c.status = 'active'
      and c.sync_calendar_id is not null and c.sync_mode <> 'off'
    where g.id = ?
    on conflict(dedupe_key) do update set
      dirty = case when jobs.state = 'running' then 1 else 0 end,
      state = case when jobs.state = 'running' then 'running' else 'pending' end,
      attempts = case when jobs.state = 'dead' then 0 else jobs.attempts end,
      run_after = ${dbNow},
      updated_at = ${dbNow}
  `).bind(circle, circle, guard);
}

/**
 * Enqueues a single member's calendar_sync job for an activity (used when attendance changes).
 */
export function enqueueMemberActivitySyncJobSql(db: D1Database, circle: string, activityId: string, userId: string) {
  return db.prepare(`
    insert into jobs (id, kind, dedupe_key, circle_id, result_sink, payload, state, dirty, attempts, run_after, updated_at)
    select
      lower(hex(randomblob(16))),
      'calendar_sync',
      'calendar_sync:' || ? || ':' || c.id,
      ?,
      'none',
      json_object('activityId', ?, 'connectionId', c.id),
      'pending',
      0,
      0,
      ${dbNow},
      ${dbNow}
    from calendar_connections c
    where c.user_id = ? and c.status = 'active' and c.sync_calendar_id is not null and c.sync_mode <> 'off'
    on conflict(dedupe_key) do update set
      dirty = case when jobs.state = 'running' then 1 else 0 end,
      state = case when jobs.state = 'running' then 'running' else 'pending' end,
      attempts = case when jobs.state = 'dead' then 0 else jobs.attempts end,
      run_after = ${dbNow},
      updated_at = ${dbNow}
  `).bind(activityId, circle, activityId, userId);
}

export async function enqueueAvailabilityRefresh(db: D1Database, circle: string, pollId: string, offset = 0) {
  const id = crypto.randomUUID();
  const dedupeKey = `availability_refresh:${pollId}:${offset}`;
  await runQuery(db.prepare(`
    insert into jobs (id, kind, dedupe_key, circle_id, result_sink, payload, state, dirty, attempts, run_after, updated_at)
    values (?, 'availability_refresh', ?, ?, 'web', ?, 'pending', 0, 0, ${dbNow}, ${dbNow})
    on conflict(dedupe_key) do update set
      dirty = case when jobs.state = 'running' then 1 else 0 end,
      state = case when jobs.state = 'running' then 'running' else 'pending' end,
      attempts = 0,
      run_after = ${dbNow},
      updated_at = ${dbNow}
  `).bind(id, dedupeKey, circle, JSON.stringify({ pollId, circleId: circle, offset })).run());
  const row = await runQuery(db.prepare("select id from jobs where dedupe_key = ?").bind(dedupeKey).first<{ id: string }>());
  return row?.id ?? id;
}

export async function listDueJobIds(db: D1Database, limit = 10) {
  const { results } = await runQuery(db.prepare(`
    select id from jobs
    where run_after <= ${dbNow} and (state = 'pending' or (state = 'running' and lease_until < ${dbNow}))
    order by run_after asc
    limit ?
  `).bind(limit).all<{ id: string }>());
  return results.map(r => r.id);
}

export async function listPendingJobsForActivity(db: D1Database, activityId: string) {
  const lower = `calendar_sync:${activityId}:`;
  const upper = `calendar_sync:${activityId};`; // ';' is ASCII ':' + 1 for indexed prefix range scan
  const { results } = await runQuery(db.prepare(`
    select id from jobs where dedupe_key >= ? and dedupe_key < ? and state = 'pending' limit 15
  `).bind(lower, upper).all<{ id: string }>());
  return results.map(r => r.id);
}

function backoffDelayMs(attempts: number, retryAfterSec?: number) {
  if (retryAfterSec && retryAfterSec > 0) return Math.min(retryAfterSec * 1000, 6 * 3600_000);
  const base = Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 6 * 3600_000);
  const jitter = Math.floor(Math.random() * Math.min(10_000, base * 0.2));
  return base + jitter;
}

export async function runJob(
  env: Partial<Pick<Env, "DB" | "APP_ORIGIN" | "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY" | "ALLOWED_GOOGLE_HOSTED_DOMAINS">>,
  jobId: string,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  if (!env.DB) return false;
  const claim = await runQuery(env.DB.prepare(`
    update jobs set state = 'running', lease_until = ${dbNow} + ?, attempts = attempts + 1, updated_at = ${dbNow}
    where id = ? and run_after <= ${dbNow} and (state = 'pending' or (state = 'running' and lease_until < ${dbNow}))
  `).bind(leaseMs, jobId).run());
  if (!claim.meta.changes) return false;

  const job = await runQuery(env.DB.prepare("select id, kind, dedupe_key, circle_id, payload, state, dirty, attempts from jobs where id = ?")
    .bind(jobId).first<JobRow>());
  if (!job) return false;

  try {
    const payload = JSON.parse(job.payload) as unknown;
    if (job.kind === "calendar_sync") {
      await runCalendarSyncJob(env, payload as CalendarSyncPayload, fetcher);
    } else if (job.kind === "calendar_cleanup") {
      await runCalendarCleanupJob(env, payload as CalendarCleanupPayload, fetcher);
    } else if (job.kind === "availability_refresh") {
      const { nextOffset } = await runAvailabilityRefreshJob(env, payload as AvailabilityRefreshPayload, fetcher);
      if (nextOffset !== null && job.circle_id) {
        const p = payload as AvailabilityRefreshPayload;
        await enqueueAvailabilityRefresh(env.DB, job.circle_id, p.pollId, nextOffset);
      }
    }

    await runQuery(env.DB.prepare(`
      update jobs set
        state = case when dirty = 1 then 'pending' else 'done' end,
        dirty = 0,
        lease_until = null,
        last_error = null,
        run_after = case when dirty = 1 then ${dbNow} else run_after end,
        updated_at = ${dbNow}
      where id = ?
    `).bind(job.id).run());
    return true;
  } catch (error) {
    const code = error instanceof CalendarAuthError ? error.code : "job_failed";
    const retrySec = error instanceof CalendarAuthError ? error.retryAfterSec : undefined;
    const isDead = job.attempts >= maxAttempts;
    const delay = backoffDelayMs(job.attempts, retrySec);
    await runQuery(env.DB.prepare(`
      update jobs set
        state = ?,
        lease_until = null,
        last_error = ?,
        run_after = ${dbNow} + ?,
        updated_at = ${dbNow}
      where id = ?
    `).bind(isDead ? "dead" : "pending", code.slice(0, 64), delay, job.id).run());
    return false;
  }
}

export async function runDueJobs(
  env: Partial<Pick<Env, "DB" | "APP_ORIGIN" | "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY" | "ALLOWED_GOOGLE_HOSTED_DOMAINS">>,
  options: { limit?: number; fetcher?: typeof fetch } = {},
) {
  if (!env.DB) return { processed: 0, succeeded: 0 };
  const ids = await listDueJobIds(env.DB, options.limit ?? 8);
  let succeeded = 0;
  for (const id of ids) {
    if (await runJob(env, id, options.fetcher)) succeeded++;
  }
  return { processed: ids.length, succeeded };
}
