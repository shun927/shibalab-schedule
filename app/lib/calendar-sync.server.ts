import { dbNow, runQuery } from "./db.server";
import {
  CalendarAuthError,
  calendarCredentials,
  decryptRefreshToken,
  deleteDedicatedCalendar,
  parseScopes,
  queryPrimaryFreeBusy,
  refreshAccessToken,
  revokeGoogleToken,
  scopeAppCreated,
  scopeFreeBusy,
  slotsOverlappingBusy,
  tokenAad,
} from "./google-calendar.server";
import type { CalendarConnectionRow, SyncMode } from "./google-calendar.server";
import { sha256 } from "./request.server";
import { zone } from "./schedule";

export type CalendarSyncPayload = { activityId: string; connectionId: string };
export type CalendarCleanupPayload = {
  connectionId: string;
  userId: string;
  tokenCt: string;
  keyVersion: number;
  syncCalendarId: string | null;
};
export type AvailabilityRefreshPayload = { pollId: string; circleId: string; offset?: number };

const base32HexAlphabet = "0123456789abcdefghijklmnopqrstuv";

/** Deterministic Google Calendar event ID (lowercase base32hex a-v0-9, 32 chars). */
export async function deterministicGoogleEventId(activityId: string, connectionId: string) {
  const hash = new Uint8Array(await sha256(`shibalab-gcal-v1:${activityId}:${connectionId}`));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of hash) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += base32HexAlphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
      if (out.length === 32) return out;
    }
  }
  return out.slice(0, 32);
}

export function shouldSyncActivity(args: {
  memberActive: boolean;
  connectionStatus: "active" | "needs_reauth";
  hasWriteScope: boolean;
  syncCalendarId: string | null;
  syncMode: SyncMode;
  cancelledAt: number | null;
  attendance: "going" | "not_going" | null;
}) {
  if (!args.memberActive || args.connectionStatus !== "active" || !args.hasWriteScope || !args.syncCalendarId) {
    return false;
  }
  if (args.cancelledAt !== null || args.syncMode === "off") return false;
  if (args.syncMode === "going") return args.attendance === "going";
  return args.attendance !== "not_going";
}

function eventBody(
  activity: { id: string; circle_id: string; title: string; venue: string; starts_at: number; ends_at: number },
  origin?: string,
) {
  const link = origin ? `${origin}/c/${activity.circle_id}/activities/${activity.id}` : "";
  return {
    summary: activity.title,
    location: activity.venue || undefined,
    description: link ? `ShibaLab Schedule\n${link}` : "ShibaLab Schedule",
    start: { dateTime: new Date(activity.starts_at).toISOString(), timeZone: zone },
    end: { dateTime: new Date(activity.ends_at).toISOString(), timeZone: zone },
    status: "confirmed",
    extendedProperties: {
      private: { activityId: activity.id, source: "shibalab-schedule" },
    },
  };
}

function classifyGoogleError(res: Response): CalendarAuthError {
  if (res.status === 401) return new CalendarAuthError("invalid_grant");
  if (res.status === 404 || res.status === 410) return new CalendarAuthError("not_found");
  if (res.status === 429 || res.status === 403) {
    const retry = Number(res.headers.get("Retry-After") ?? "60");
    return new CalendarAuthError("rate_limited", Number.isFinite(retry) ? retry : 60);
  }
  return new CalendarAuthError("api_error");
}

export async function runCalendarSyncJob(
  env: Partial<Pick<Env, "DB" | "APP_ORIGIN" | "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY" | "ALLOWED_GOOGLE_HOSTED_DOMAINS">>,
  payload: CalendarSyncPayload,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!env.DB) return;
  const row = await runQuery(env.DB.prepare(`
    select
      a.id activity_id, a.circle_id, a.title, a.venue, a.starts_at, a.ends_at, a.version, a.cancelled_at,
      c.id connection_id, c.user_id, c.google_sub, c.account_label, c.scopes, c.token_ct, c.key_version,
      c.sync_calendar_id, c.sync_mode, c.status conn_status, c.last_synced_at,
      (select status from memberships m where m.circle_id = a.circle_id and m.user_id = c.user_id) member_status,
      (select attendance from activity_attendees r where r.activity_id = a.id and r.user_id = c.user_id) attendance,
      s.calendar_id synced_calendar_id, s.google_event_id, s.synced_signature, s.present synced_present
    from activities a
    join calendar_connections c on c.id = ?
    left join calendar_syncs s on s.activity_id = a.id and s.connection_id = c.id
    where a.id = ?
  `).bind(payload.connectionId, payload.activityId).first<{
    activity_id: string; circle_id: string; title: string; venue: string; starts_at: number; ends_at: number;
    version: number; cancelled_at: number | null;
    connection_id: string; user_id: string; google_sub: string; account_label: string; scopes: string;
    token_ct: string; key_version: number; sync_calendar_id: string | null; sync_mode: SyncMode;
    conn_status: "active" | "needs_reauth"; last_synced_at: number | null;
    member_status: string | null; attendance: "going" | "not_going" | null;
    synced_calendar_id: string | null; google_event_id: string | null; synced_signature: string | null; synced_present: number | null;
  }>());

  if (!row) return; // Activity or connection deleted

  const hasWriteScope = parseScopes(row.scopes).includes(scopeAppCreated);
  const desired = shouldSyncActivity({
    memberActive: row.member_status === "active",
    connectionStatus: row.conn_status,
    hasWriteScope,
    syncCalendarId: row.sync_calendar_id,
    syncMode: row.sync_mode,
    cancelledAt: row.cancelled_at,
    attendance: row.attendance,
  });

  const targetCalendarId = row.synced_calendar_id ?? row.sync_calendar_id;
  if (!targetCalendarId) return;

  const googleEventId = row.google_event_id ?? await deterministicGoogleEventId(row.activity_id, row.connection_id);
  const signature = `${row.version}:${row.cancelled_at ?? 0}:${desired ? 1 : 0}`;
  const alreadyPresent = row.synced_present === 1;

  if (!desired && !alreadyPresent) return; // Nothing to create or delete
  if (desired && alreadyPresent && row.synced_signature === signature) return; // Already up to date

  const connection: Pick<CalendarConnectionRow, "id" | "user_id" | "token_ct" | "key_version"> = {
    id: row.connection_id,
    user_id: row.user_id,
    token_ct: row.token_ct,
    key_version: row.key_version,
  };

  try {
    const { accessToken } = await refreshAccessToken(env, connection, fetcher);
    const calPath = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(targetCalendarId)}/events`;

    if (desired) {
      // Persist deterministic ID before external write so crashes converge idempotently
      await runQuery(env.DB.prepare(`
        insert into calendar_syncs (activity_id, connection_id, calendar_id, google_event_id, synced_signature, present, sync_status, updated_at)
        values (?, ?, ?, ?, '', ?, 'pending', ${dbNow})
        on conflict(activity_id, connection_id) do update set sync_status = 'pending', updated_at = ${dbNow}
      `).bind(row.activity_id, row.connection_id, targetCalendarId, googleEventId, alreadyPresent ? 1 : 0).run());

      const body = eventBody({
        id: row.activity_id,
        circle_id: row.circle_id,
        title: row.title,
        venue: row.venue,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
      }, env.APP_ORIGIN);

      if (!alreadyPresent) {
        const insertRes = await fetcher(calPath, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ id: googleEventId, ...body }),
          redirect: "manual",
          signal: AbortSignal.timeout(9_000),
        });
        if (insertRes.status === 409) {
          // Already exists (e.g. re-joining after delete or retry after timeout) -> PUT update with status=confirmed
          const updateRes = await fetcher(`${calPath}/${encodeURIComponent(googleEventId)}`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            redirect: "manual",
            signal: AbortSignal.timeout(9_000),
          });
          if (!updateRes.ok) throw classifyGoogleError(updateRes);
        } else if (!insertRes.ok) {
          throw classifyGoogleError(insertRes);
        }
      } else {
        const updateRes = await fetcher(`${calPath}/${encodeURIComponent(googleEventId)}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(9_000),
        });
        if (updateRes.status === 404 || updateRes.status === 410) {
          const insertRes = await fetcher(calPath, {
            method: "POST",
            headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ id: googleEventId, ...body }),
            redirect: "manual",
            signal: AbortSignal.timeout(9_000),
          });
          if (!insertRes.ok) throw classifyGoogleError(insertRes);
        } else if (!updateRes.ok) {
          throw classifyGoogleError(updateRes);
        }
      }

      await runQuery(env.DB.batch([
        env.DB.prepare(`
          update calendar_syncs set synced_signature = ?, present = 1, sync_status = 'synced', updated_at = ${dbNow}
          where activity_id = ? and connection_id = ?
        `).bind(signature, row.activity_id, row.connection_id),
        env.DB.prepare(`update calendar_connections set last_synced_at = ${dbNow}, updated_at = ${dbNow} where id = ?`)
          .bind(row.connection_id),
      ]));
      return;
    }

    // !desired && alreadyPresent -> delete from Google Calendar
    const delRes = await fetcher(`${calPath}/${encodeURIComponent(googleEventId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(9_000),
    });
    if (!delRes.ok && delRes.status !== 404 && delRes.status !== 410) {
      throw classifyGoogleError(delRes);
    }

    await runQuery(env.DB.batch([
      env.DB.prepare(`
        update calendar_syncs set synced_signature = ?, present = 0, sync_status = 'synced', updated_at = ${dbNow}
        where activity_id = ? and connection_id = ?
      `).bind(signature, row.activity_id, row.connection_id),
      env.DB.prepare(`update calendar_connections set last_synced_at = ${dbNow}, updated_at = ${dbNow} where id = ?`)
        .bind(row.connection_id),
    ]));
  } catch (error) {
    if (error instanceof CalendarAuthError && error.code === "invalid_grant") {
      await runQuery(env.DB.batch([
        env.DB.prepare(`update calendar_connections set status = 'needs_reauth', updated_at = ${dbNow} where id = ?`).bind(row.connection_id),
        env.DB.prepare(`
          insert into calendar_syncs (activity_id, connection_id, calendar_id, google_event_id, synced_signature, present, sync_status, updated_at)
          values (?, ?, ?, ?, '', ?, 'needs_reauth', ${dbNow})
          on conflict(activity_id, connection_id) do update set sync_status = 'needs_reauth', updated_at = ${dbNow}
        `).bind(row.activity_id, row.connection_id, targetCalendarId, googleEventId, alreadyPresent ? 1 : 0),
      ]));
      return; // Terminal until user reconnects
    }
    await runQuery(env.DB.prepare(`
      insert into calendar_syncs (activity_id, connection_id, calendar_id, google_event_id, synced_signature, present, sync_status, updated_at)
      values (?, ?, ?, ?, '', ?, 'failed', ${dbNow})
      on conflict(activity_id, connection_id) do update set sync_status = 'failed', updated_at = ${dbNow}
    `).bind(row.activity_id, row.connection_id, targetCalendarId, googleEventId, alreadyPresent ? 1 : 0).run());
    throw error;
  }
}

export async function runCalendarCleanupJob(
  env: Partial<Pick<Env, "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY" | "ALLOWED_GOOGLE_HOSTED_DOMAINS">>,
  payload: CalendarCleanupPayload,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const creds = calendarCredentials(env);
  if (!creds) return;
  const conn = {
    id: payload.connectionId,
    user_id: payload.userId,
    token_ct: payload.tokenCt,
    key_version: payload.keyVersion,
  };
  let refreshToken = "";
  if (payload.syncCalendarId) {
    try {
      const refreshed = await refreshAccessToken(env, conn, fetcher);
      refreshToken = refreshed.refreshToken;
      const deleted = await deleteDedicatedCalendar(refreshed.accessToken, payload.syncCalendarId, fetcher);
      if (!deleted) throw new CalendarAuthError("api_error");
    } catch (error) {
      if (!(error instanceof CalendarAuthError && error.code === "invalid_grant")) throw error;
    }
  }
  if (!refreshToken) {
    refreshToken = await decryptRefreshToken(creds.tokenKey, payload.tokenCt, tokenAad(payload.connectionId, payload.userId, payload.keyVersion));
  }
  const revoked = await revokeGoogleToken(refreshToken, fetcher);
  if (!revoked) throw new CalendarAuthError("api_error");
}

const availabilityBatchSize = 12;

export async function runAvailabilityRefreshJob(
  env: Partial<Pick<Env, "DB" | "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY" | "ALLOWED_GOOGLE_HOSTED_DOMAINS">>,
  payload: AvailabilityRefreshPayload,
  fetcher: typeof fetch = fetch,
): Promise<{ nextOffset: number | null }> {
  if (!env.DB) return { nextOffset: null };
  const offset = payload.offset ?? 0;

  const [pollQuery, slotsQuery, membersQuery] = await runQuery(env.DB.batch([
    env.DB.prepare("select id, state, deadline from polls where id = ? and circle_id = ?").bind(payload.pollId, payload.circleId),
    env.DB.prepare("select id, starts_at, ends_at from poll_slots where poll_id = ? and retired_at is null order by starts_at").bind(payload.pollId),
    env.DB.prepare(`
      select c.id, c.user_id, c.google_sub, c.account_label, c.scopes, c.token_ct, c.key_version,
        c.sync_calendar_id, c.sync_mode, c.status, c.last_synced_at
      from memberships m
      join calendar_preferences p on p.circle_id = m.circle_id and p.user_id = m.user_id and p.share_availability = 1
      join calendar_connections c on c.user_id = m.user_id and c.status = 'active'
      where m.circle_id = ? and m.status = 'active'
      order by m.user_id
      limit ? offset ?
    `).bind(payload.circleId, availabilityBatchSize + 1, offset),
  ]));

  const poll = (pollQuery.results as { id: string; state: string; deadline: number }[])[0];
  if (!poll || (poll.state !== "draft" && poll.state !== "open") || poll.deadline <= Date.now()) {
    await runQuery(env.DB.prepare("delete from poll_availability where poll_id = ?").bind(payload.pollId).run());
    return { nextOffset: null };
  }

  const slotRows = slotsQuery.results as { id: string; starts_at: number; ends_at: number }[];
  if (!slotRows.length) return { nextOffset: null };

  const allMembers = (membersQuery.results as CalendarConnectionRow[]).filter(m => parseScopes(m.scopes).includes(scopeFreeBusy));
  const hasMore = allMembers.length > availabilityBatchSize;
  const batch = allMembers.slice(0, availabilityBatchSize);

  const timeMin = new Date(Math.min(...slotRows.map(s => s.starts_at))).toISOString();
  const timeMax = new Date(Math.max(...slotRows.map(s => s.ends_at))).toISOString();
  const slotInputs = slotRows.map(s => ({ starts_at: new Date(s.starts_at).toISOString(), ends_at: new Date(s.ends_at).toISOString() }));

  const writeStatements: D1PreparedStatement[] = [];
  for (const conn of batch) {
    try {
      const { accessToken } = await refreshAccessToken(env, conn, fetcher);
      const busy = await queryPrimaryFreeBusy(accessToken, timeMin, timeMax, fetcher);
      const flags = slotsOverlappingBusy(slotInputs, busy);
      for (let i = 0; i < slotRows.length; i++) {
        writeStatements.push(env.DB.prepare(`
          insert into poll_availability (poll_id, slot_id, user_id, free, checked_at)
          values (?, ?, ?, ?, ${dbNow})
          on conflict(slot_id, user_id) do update set free = excluded.free, checked_at = ${dbNow}
        `).bind(payload.pollId, slotRows[i].id, conn.user_id, flags[i] ? 0 : 1));
      }
    } catch (error) {
      if (error instanceof CalendarAuthError && error.code === "invalid_grant") {
        writeStatements.push(env.DB.prepare(`update calendar_connections set status = 'needs_reauth', updated_at = ${dbNow} where id = ?`).bind(conn.id));
      }
      // Failure for one member leaves them as "unknown" without breaking other members
    }
  }
  if (writeStatements.length) await runQuery(env.DB.batch(writeStatements));
  return { nextOffset: hasMore ? offset + availabilityBatchSize : null };
}
