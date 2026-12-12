import { createRemoteJWKSet, jwtVerify } from "jose";
import { asMember, changed, DatabaseError, dbNow, runQuery } from "./db.server";
import type { Actor } from "./db.server";
import { safeNext } from "./google.server";
import { encodeBase64url, randomToken, sha256, tokenHash } from "./request.server";
import type { RequestState } from "./request.server";
import { zone } from "./schedule";
import type { SlotInput } from "./schedule";

export const scopeFreeBusy = "https://www.googleapis.com/auth/calendar.freebusy";
export const scopeAppCreated = "https://www.googleapis.com/auth/calendar.app.created";

export type CalendarGrant = "freebusy" | "write";
export type SyncMode = "off" | "not_declined" | "going";

export type CalendarConnectionSummary = {
  id: string;
  accountLabel: string;
  hasFreeBusy: boolean;
  hasWrite: boolean;
  syncCalendarId: string | null;
  syncMode: SyncMode;
  status: "active" | "needs_reauth";
  lastSyncedAt: string | null;
  shareAvailability: boolean;
};

export type CalendarConnectionRow = {
  id: string;
  user_id: string;
  google_sub: string;
  account_label: string;
  scopes: string;
  token_ct: string;
  key_version: number;
  sync_calendar_id: string | null;
  sync_mode: SyncMode;
  status: "active" | "needs_reauth";
  last_synced_at: number | null;
};

export class CalendarAuthError extends Error {
  constructor(readonly code: "invalid_grant" | "rate_limited" | "api_error" | "not_found", readonly retryAfterSec?: number) {
    super(code);
  }
}

const issuer = "https://accounts.google.com";
const signingKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const keyCache = new Map<string, Promise<CryptoKey>>();

function cookieName(state: RequestState) {
  return `${state.secure ? "__Host-" : ""}gcal-flow`;
}

export function calendarCredentials(env: Partial<Pick<Env, "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY">>) {
  const clientId = env.GOOGLE_CALENDAR_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim();
  const tokenKey = env.CALENDAR_TOKEN_KEY?.trim();
  if (!clientId || !clientSecret || !tokenKey) return null;
  return { clientId, clientSecret, tokenKey };
}

export function calendarOAuthConfigured(env: Partial<Pick<Env, "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY">>) {
  return calendarCredentials(env) !== null;
}

export function isInAppWebView(userAgent: string | null) {
  if (!userAgent) return false;
  return /\bLine\/|\bDiscord\b|FBAN|FBAV|Instagram|MicroMessenger/i.test(userAgent);
}

function decodeBase64(value: string) {
  const norm = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 ? "=".repeat(4 - (norm.length % 4)) : "";
  return Uint8Array.from(atob(norm + pad), ch => ch.charCodeAt(0));
}

async function importAesKey(rawBase64: string) {
  let promise = keyCache.get(rawBase64);
  if (!promise) {
    promise = (async () => {
      const bytes = decodeBase64(rawBase64);
      if (bytes.byteLength !== 32) throw new Error("CALENDAR_TOKEN_KEY must be 32 bytes (base64)");
      return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    })();
    keyCache.set(rawBase64, promise);
  }
  return promise;
}

export async function encryptRefreshToken(rawKey: string, plaintext: string, aadText: string) {
  const key = await importAesKey(rawKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(aadText);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, new TextEncoder().encode(plaintext)));
  const combined = new Uint8Array(12 + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(cipher, 12);
  return encodeBase64url(combined);
}

export async function decryptRefreshToken(rawKey: string, encoded: string, aadText: string) {
  const key = await importAesKey(rawKey);
  const combined = decodeBase64(encoded);
  if (combined.byteLength < 29) throw new Error("Invalid ciphertext");
  const iv = combined.subarray(0, 12);
  const cipher = combined.subarray(12);
  const aad = new TextEncoder().encode(aadText);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, cipher);
  return new TextDecoder().decode(plain);
}

export function tokenAad(connectionId: string, userId: string, keyVersion: number) {
  return `${connectionId}:${userId}:v${keyVersion}`;
}

export function parseScopes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export async function getCalendarConnectionSummary(
  db: D1Database,
  actor: Actor,
  circle: string,
): Promise<CalendarConnectionSummary | null> {
  const row = await runQuery(asMember(db, actor, circle, `
    select c.id, c.account_label, c.scopes, c.sync_calendar_id, c.sync_mode, c.status, c.last_synced_at,
      coalesce(p.share_availability, 0) share_availability
    from actor
    join calendar_connections c on c.user_id = actor.user_id
    left join calendar_preferences p on p.circle_id = actor.circle_id and p.user_id = actor.user_id
  `).first<{
    id: string; account_label: string; scopes: string; sync_calendar_id: string | null;
    sync_mode: SyncMode; status: "active" | "needs_reauth"; last_synced_at: number | null; share_availability: number;
  }>());
  if (!row) return null;
  const scopes = parseScopes(row.scopes);
  return {
    id: row.id,
    accountLabel: row.account_label,
    hasFreeBusy: scopes.includes(scopeFreeBusy),
    hasWrite: scopes.includes(scopeAppCreated),
    syncCalendarId: row.sync_calendar_id,
    syncMode: row.sync_mode,
    status: row.status,
    lastSyncedAt: row.last_synced_at ? new Date(row.last_synced_at).toISOString() : null,
    shareAvailability: row.share_availability === 1,
  };
}

export async function startCalendarOAuth(
  state: RequestState,
  actor: Actor,
  circle: string,
  grant: CalendarGrant,
  nextPath: string,
) {
  const creds = calendarCredentials(state.env);
  if (!creds) throw new Response("Google カレンダー連携の設定が必要です。", { status: 503 });

  const existing = await runQuery(state.env.DB.prepare(
    "select account_label from calendar_connections where user_id = ?",
  ).bind(actor.id).first<{ account_label: string }>());

  const rawState = randomToken();
  const stateHash = await tokenHash(rawState);
  const verifier = randomToken();
  const safeReturn = safeNext(nextPath);
  const expiresAt = Date.now() + 600_000;

  const result = await runQuery(asMember(state.env.DB, actor, circle, `
    insert into calendar_oauth_flows (state_hash, user_id, session_hash, circle_id, grant_kind, verifier, next_path, expires_at)
    select ?, actor.user_id, ?, actor.circle_id, ?, ?, ?, ? from actor
  `, stateHash, actor.sessionHash, grant, verifier, safeReturn, expiresAt).run());
  changed(result);

  state.writeCookie(cookieName(state), rawState, "/", 600);

  const requestedScope = grant === "write" ? `openid email ${scopeAppCreated}` : `openid email ${scopeFreeBusy}`;
  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: `${state.origin}/auth/google-calendar/callback`,
    response_type: "code",
    scope: requestedScope,
    state: rawState,
    code_challenge: encodeBase64url(await sha256(verifier)),
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: existing ? "consent" : "select_account consent",
    include_granted_scopes: "true",
  });
  if (existing?.account_label && existing.account_label.includes("@")) {
    params.set("login_hint", existing.account_label);
  }
  return `${issuer}/o/oauth2/v2/auth?${params}`;
}

async function createDedicatedCalendar(accessToken: string, fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher("https://www.googleapis.com/calendar/v3/calendars", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      summary: "ShibaLab Schedule",
      description: "ShibaLab Schedule で確定したサークル予定",
      timeZone: zone,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(9_000),
  });
  if (!response.ok) throw new Error("Failed to create dedicated calendar");
  const body = await response.json() as { id?: string };
  if (!body.id) throw new Error("Missing created calendar id");
  return body.id;
}

export type VerifiedCalendarIdentity = {
  sub: string;
  email?: string;
};

async function verifyCalendarIdToken(idToken: string, clientId: string): Promise<VerifiedCalendarIdentity> {
  const { payload } = await jwtVerify(idToken, signingKeys, {
    issuer: [issuer, "accounts.google.com"],
    audience: clientId,
    requiredClaims: ["exp", "sub"],
    algorithms: ["RS256"],
  });
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("Missing subject claim");
  return {
    sub: payload.sub,
    email: typeof payload.email === "string" ? payload.email : undefined,
  };
}

export type CompleteCalendarOAuthResult =
  | { ok: true; nextPath: string; grantedFreeBusy: boolean; grantedWrite: boolean; requestedGrant: CalendarGrant }
  | { ok: false; nextPath: string; reason: "cancelled" | "denied" | "error" };

export async function completeCalendarOAuth(
  state: RequestState,
  actor: Actor,
  options?: {
    fetcher?: typeof fetch;
    verifyIdToken?: (idToken: string, clientId: string) => Promise<VerifiedCalendarIdentity>;
  },
): Promise<CompleteCalendarOAuthResult> {
  const fetcher = options?.fetcher ?? fetch;
  const verifyIdToken = options?.verifyIdToken ?? verifyCalendarIdToken;
  const creds = calendarCredentials(state.env);
  const urlParams = new URL(state.request.url).searchParams;
  const cookieState = state.cookies.get(cookieName(state));
  state.writeCookie(cookieName(state), "", "/", 0);

  const returnedState = urlParams.get("state");
  if (!creds || !cookieState || !returnedState || cookieState !== returnedState) {
    return { ok: false, nextPath: "/", reason: "error" };
  }

  const stateHash = await tokenHash(returnedState);
  const [flowQuery] = await runQuery(state.env.DB.batch([
    state.env.DB.prepare(`
      select circle_id, grant_kind, verifier, next_path from calendar_oauth_flows
      where state_hash = ? and user_id = ? and session_hash = ? and expires_at > ${dbNow}
    `).bind(stateHash, actor.id, actor.sessionHash),
    state.env.DB.prepare("delete from calendar_oauth_flows where state_hash = ?").bind(stateHash),
  ]));

  const flow = (flowQuery.results as { circle_id: string; grant_kind: CalendarGrant; verifier: string; next_path: string }[])[0];
  if (!flow) return { ok: false, nextPath: "/", reason: "error" };
  const nextPath = safeNext(flow.next_path);

  if (urlParams.get("error")) {
    return { ok: false, nextPath, reason: "cancelled" };
  }
  const code = urlParams.get("code");
  if (!code) return { ok: false, nextPath, reason: "error" };

  try {
    const tokenRes = await fetcher("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: `${state.origin}/auth/google-calendar/callback`,
        code_verifier: flow.verifier,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(9_000),
    });
    if (!tokenRes.ok) return { ok: false, nextPath, reason: "error" };
    const tokenBody = await tokenRes.json() as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      scope?: string;
    };
    if (!tokenBody.access_token || !tokenBody.id_token) return { ok: false, nextPath, reason: "error" };

    // Allow any Google account (including personal Gmail) for calendar integration
    const identity = await verifyIdToken(tokenBody.id_token, creds.clientId);

    const existing = await runQuery(state.env.DB.prepare(`
      select id, google_sub, scopes, token_ct, key_version, sync_calendar_id, sync_mode from calendar_connections where user_id = ?
    `).bind(actor.id).first<{
      id: string; google_sub: string; scopes: string; token_ct: string; key_version: number; sync_calendar_id: string | null; sync_mode: SyncMode;
    }>());

    const sameAccount = existing !== null && existing.google_sub === identity.sub;
    const returnedScopes = (tokenBody.scope ?? "").split(/\s+/).filter(Boolean);
    const requestedScope = flow.grant_kind === "write" ? scopeAppCreated : scopeFreeBusy;
    if (!returnedScopes.includes(requestedScope)) {
      return { ok: false, nextPath, reason: "denied" };
    }

    const connectionId = sameAccount ? existing.id : crypto.randomUUID();
    const keyVersion = sameAccount ? existing.key_version : 1;
    const grantedScopes = new Set([
      ...(sameAccount ? parseScopes(existing.scopes) : []),
      ...returnedScopes,
    ]);
    const relevantScopes = [...grantedScopes].filter(s => s === scopeFreeBusy || s === scopeAppCreated);

    let tokenCt = sameAccount ? existing.token_ct : "";
    if (tokenBody.refresh_token) {
      tokenCt = await encryptRefreshToken(creds.tokenKey, tokenBody.refresh_token, tokenAad(connectionId, actor.id, keyVersion));
    }
    if (!tokenCt) return { ok: false, nextPath, reason: "error" };

    let syncCalendarId = sameAccount ? existing.sync_calendar_id : null;
    let syncMode: SyncMode = sameAccount ? existing.sync_mode : "off";
    if (relevantScopes.includes(scopeAppCreated)) {
      if (!syncCalendarId) {
        syncCalendarId = await createDedicatedCalendar(tokenBody.access_token, fetcher);
      }
      if (syncMode === "off" && flow.grant_kind === "write") {
        syncMode = "not_declined";
      }
    }

    const accountLabel = identity.email ? identity.email.slice(0, 254) : "Google アカウント";
    if (existing && !sameAccount) {
      // Best-effort revoke old account token and replace connection cleanly
      try {
        const oldRefresh = await decryptRefreshToken(creds.tokenKey, existing.token_ct, tokenAad(existing.id, actor.id, existing.key_version));
        await revokeGoogleToken(oldRefresh, fetcher);
      } catch {
        // Non-blocking cleanup
      }
      await runQuery(state.env.DB.batch([
        state.env.DB.prepare("delete from poll_availability where user_id = ?").bind(actor.id),
        state.env.DB.prepare("delete from calendar_connections where id = ? and user_id = ?").bind(existing.id, actor.id),
        state.env.DB.prepare(`
          insert into calendar_connections (id, user_id, google_sub, account_label, scopes, token_ct, key_version, sync_calendar_id, sync_mode, status, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ${dbNow})
        `).bind(connectionId, actor.id, identity.sub, accountLabel, JSON.stringify(relevantScopes), tokenCt, keyVersion, syncCalendarId, syncMode),
      ]));
    } else {
      await runQuery(state.env.DB.prepare(`
        insert into calendar_connections (id, user_id, google_sub, account_label, scopes, token_ct, key_version, sync_calendar_id, sync_mode, status, updated_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ${dbNow})
        on conflict(user_id) do update set
          account_label = excluded.account_label,
          scopes = excluded.scopes,
          token_ct = excluded.token_ct,
          sync_calendar_id = excluded.sync_calendar_id,
          sync_mode = excluded.sync_mode,
          status = 'active',
          updated_at = ${dbNow}
      `).bind(connectionId, actor.id, identity.sub, accountLabel, JSON.stringify(relevantScopes), tokenCt, keyVersion, syncCalendarId, syncMode).run());
    }

    return {
      ok: true,
      nextPath,
      grantedFreeBusy: relevantScopes.includes(scopeFreeBusy),
      grantedWrite: relevantScopes.includes(scopeAppCreated),
      requestedGrant: flow.grant_kind,
    };
  } catch {
    return { ok: false, nextPath, reason: "error" };
  }
}

export async function refreshAccessToken(
  env: Partial<Pick<Env, "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY">>,
  connection: Pick<CalendarConnectionRow, "id" | "user_id" | "token_ct" | "key_version">,
  fetcher: typeof fetch = fetch,
): Promise<{ accessToken: string; refreshToken: string }> {
  const creds = calendarCredentials(env);
  if (!creds) throw new CalendarAuthError("api_error");
  const refreshToken = await decryptRefreshToken(creds.tokenKey, connection.token_ct, tokenAad(connection.id, connection.user_id, connection.key_version));
  const res = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(9_000),
  });
  if (res.status === 400 || res.status === 401) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    if (body.error === "invalid_grant" || res.status === 401) throw new CalendarAuthError("invalid_grant");
    throw new CalendarAuthError("api_error");
  }
  if (res.status === 429) {
    const retry = Number(res.headers.get("Retry-After") ?? "60");
    throw new CalendarAuthError("rate_limited", Number.isFinite(retry) ? retry : 60);
  }
  if (!res.ok) throw new CalendarAuthError("api_error");
  const body = await res.json() as { access_token?: string };
  if (!body.access_token) throw new CalendarAuthError("api_error");
  return { accessToken: body.access_token, refreshToken };
}

export async function queryPrimaryFreeBusy(
  accessToken: string,
  timeMin: string,
  timeMax: string,
  fetcher: typeof fetch = fetch,
): Promise<{ start: number; end: number }[]> {
  const res = await fetcher("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      timeMin,
      timeMax,
      timeZone: zone,
      items: [{ id: "primary" }],
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(9_000),
  });
  if (res.status === 401) throw new CalendarAuthError("invalid_grant");
  if (res.status === 429) {
    const retry = Number(res.headers.get("Retry-After") ?? "60");
    throw new CalendarAuthError("rate_limited", Number.isFinite(retry) ? retry : 60);
  }
  if (!res.ok) throw new CalendarAuthError("api_error");
  const body = await res.json() as {
    calendars?: { primary?: { busy?: { start: string; end: string }[]; errors?: unknown[] } };
  };
  const primary = body.calendars?.primary;
  if (!primary || primary.errors?.length) throw new CalendarAuthError("api_error");
  return (primary.busy ?? [])
    .map(interval => ({ start: Date.parse(interval.start), end: Date.parse(interval.end) }))
    .filter(interval => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end > interval.start);
}

/** Pure half-open interval overlap check: [slot.start, slot.end) overlaps [busy.start, busy.end). */
export function slotsOverlappingBusy(slots: SlotInput[], busy: { start: number; end: number }[]): boolean[] {
  return slots.map(slot => {
    const start = Date.parse(slot.starts_at);
    const end = Date.parse(slot.ends_at);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    return busy.some(interval => interval.start < end && start < interval.end);
  });
}

export async function checkOwnBusySlots(
  env: Partial<Pick<Env, "DB" | "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY">>,
  actor: Actor,
  circle: string,
  slots: SlotInput[],
  fetcher: typeof fetch = fetch,
): Promise<{ ok: true; busyFlags: boolean[] } | { ok: false; reason: "not_connected" | "needs_reauth" | "failed" }> {
  if (!env.DB || !slots.length) return { ok: true, busyFlags: [] };
  const conn = await runQuery(asMember(env.DB, actor, circle, `
    select c.id, c.user_id, c.google_sub, c.account_label, c.scopes, c.token_ct, c.key_version,
      c.sync_calendar_id, c.sync_mode, c.status, c.last_synced_at
    from actor join calendar_connections c on c.user_id = actor.user_id
  `).first<CalendarConnectionRow>());
  if (!conn || !parseScopes(conn.scopes).includes(scopeFreeBusy)) return { ok: false, reason: "not_connected" };
  if (conn.status === "needs_reauth") return { ok: false, reason: "needs_reauth" };

  const starts = slots.map(s => Date.parse(s.starts_at)).filter(Number.isFinite);
  const ends = slots.map(s => Date.parse(s.ends_at)).filter(Number.isFinite);
  if (!starts.length || !ends.length) return { ok: true, busyFlags: slots.map(() => false) };

  const timeMin = new Date(Math.min(...starts)).toISOString();
  const timeMax = new Date(Math.max(...ends)).toISOString();

  try {
    const { accessToken } = await refreshAccessToken(env, conn, fetcher);
    const busy = await queryPrimaryFreeBusy(accessToken, timeMin, timeMax, fetcher);
    return { ok: true, busyFlags: slotsOverlappingBusy(slots, busy) };
  } catch (error) {
    if (error instanceof CalendarAuthError && error.code === "invalid_grant") {
      await runQuery(env.DB.prepare(`update calendar_connections set status = 'needs_reauth', updated_at = ${dbNow} where id = ?`).bind(conn.id).run());
      return { ok: false, reason: "needs_reauth" };
    }
    return { ok: false, reason: "failed" };
  }
}

export async function updateCalendarSettings(
  db: D1Database,
  actor: Actor,
  circle: string,
  input: { syncMode?: SyncMode; shareAvailability?: boolean },
) {
  const statements: D1PreparedStatement[] = [];
  if (input.syncMode !== undefined) {
    statements.push(asMember(db, actor, circle, `
      update calendar_connections set sync_mode = ?, updated_at = ${dbNow}
      where user_id = (select user_id from actor)
    `, input.syncMode));
  }
  if (input.shareAvailability !== undefined) {
    statements.push(asMember(db, actor, circle, `
      insert into calendar_preferences (circle_id, user_id, share_availability)
      select actor.circle_id, actor.user_id, ? from actor where true
      on conflict(circle_id, user_id) do update set share_availability = excluded.share_availability
    `, input.shareAvailability ? 1 : 0));
    if (!input.shareAvailability) {
      statements.push(asMember(db, actor, circle, `
        delete from poll_availability where user_id = (select user_id from actor)
          and poll_id in (select id from polls where circle_id = (select circle_id from actor))
      `));
    }
  }
  if (statements.length) await runQuery(db.batch(statements));
}

export async function revokeGoogleToken(refreshToken: string, fetcher: typeof fetch = fetch) {
  const res = await fetcher("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: refreshToken }),
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  return res.ok || res.status === 400;
}

export async function deleteDedicatedCalendar(accessToken: string, calendarId: string, fetcher: typeof fetch = fetch) {
  const res = await fetcher(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  return res.ok || res.status === 404 || res.status === 410;
}

export async function disconnectCalendarConnection(
  env: Partial<Pick<Env, "DB" | "GOOGLE_CALENDAR_CLIENT_ID" | "GOOGLE_CALENDAR_CLIENT_SECRET" | "CALENDAR_TOKEN_KEY">>,
  actor: Actor,
  circle: string,
  deleteCalendar: boolean,
  fetcher: typeof fetch = fetch,
): Promise<{ disconnected: boolean; cleanupQueued: boolean }> {
  if (!env.DB) return { disconnected: false, cleanupQueued: false };
  const conn = await runQuery(asMember(env.DB, actor, circle, `
    select c.id, c.user_id, c.google_sub, c.account_label, c.scopes, c.token_ct, c.key_version,
      c.sync_calendar_id, c.sync_mode, c.status, c.last_synced_at
    from actor join calendar_connections c on c.user_id = actor.user_id
  `).first<CalendarConnectionRow>());
  if (!conn) return { disconnected: false, cleanupQueued: false };

  let remoteOk = true;
  try {
    const creds = calendarCredentials(env);
    if (creds) {
      let refreshToken = "";
      if (deleteCalendar && conn.sync_calendar_id && parseScopes(conn.scopes).includes(scopeAppCreated)) {
        try {
          const refreshed = await refreshAccessToken(env, conn, fetcher);
          refreshToken = refreshed.refreshToken;
          const deleted = await deleteDedicatedCalendar(refreshed.accessToken, conn.sync_calendar_id, fetcher);
          if (!deleted) remoteOk = false;
        } catch (err) {
          if (!(err instanceof CalendarAuthError && err.code === "invalid_grant")) remoteOk = false;
        }
      }
      if (!refreshToken) {
        refreshToken = await decryptRefreshToken(creds.tokenKey, conn.token_ct, tokenAad(conn.id, conn.user_id, conn.key_version));
      }
      const revoked = await revokeGoogleToken(refreshToken, fetcher);
      if (!revoked) remoteOk = false;
    }
  } catch {
    remoteOk = false;
  }

  // Always remove local connection & availability rows immediately
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("delete from poll_availability where user_id = ?").bind(actor.id),
    env.DB.prepare("delete from calendar_preferences where user_id = ?").bind(actor.id),
    env.DB.prepare("delete from calendar_connections where id = ? and user_id = ?").bind(conn.id, actor.id),
  ];
  if (!remoteOk) {
    const jobId = crypto.randomUUID();
    statements.push(env.DB.prepare(`
      insert into jobs (id, kind, dedupe_key, circle_id, payload, state, run_after, updated_at)
      values (?, 'calendar_cleanup', ?, ?, ?, 'pending', ${dbNow} + 30000, ${dbNow})
      on conflict(dedupe_key) do nothing
    `).bind(
      jobId,
      `calendar_cleanup:${conn.id}`,
      circle,
      JSON.stringify({
        connectionId: conn.id,
        userId: conn.user_id,
        tokenCt: conn.token_ct,
        keyVersion: conn.key_version,
        syncCalendarId: deleteCalendar ? conn.sync_calendar_id : null,
      }),
    ));
  }
  await runQuery(env.DB.batch(statements));
  return { disconnected: true, cleanupQueued: !remoteOk };
}
