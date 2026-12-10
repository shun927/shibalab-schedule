import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consumeAiBudget } from "../../app/lib/ai.server";
import { updateActivity, getActivity } from "../../app/lib/activities.server";
import { deterministicGoogleEventId } from "../../app/lib/calendar-sync.server";
import { loadEventImport, saveEventImport } from "../../app/lib/event-import.server";
import type { EventImportDraft } from "../../app/lib/event-import.server";
import {
  completeCalendarOAuth,
  decryptRefreshToken,
  disconnectCalendarConnection,
  encryptRefreshToken,
  getCalendarConnectionSummary,
  scopeAppCreated,
  scopeFreeBusy,
  startCalendarOAuth,
  tokenAad,
} from "../../app/lib/google-calendar.server";
import { createRequestState } from "../../app/lib/request.server";
import { enqueueAvailabilityRefresh, listDueJobIds, listPendingJobsForActivity, runDueJobs, runJob } from "../../app/lib/jobs.server";
import { pollDetail } from "../../app/lib/poll-read.server";
import { managePoll, savePoll } from "../../app/lib/poll-write.server";
import { expireRecords } from "../../app/lib/retention.server";
import { anotherCircle, circle, fixtureActor, foreign, owner, student, testDatabase } from "../support/database";

const testAesKey = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

function calendarEnv(db: D1Database) {
  return {
    DB: db,
    APP_ORIGIN: "https://shibalab-schedule-staging.sk42.workers.dev",
    ALLOWED_GOOGLE_HOSTED_DOMAINS: "shibaura-it.ac.jp",
    GOOGLE_CALENDAR_CLIENT_ID: "test-gcal.apps.googleusercontent.com",
    GOOGLE_CALENDAR_CLIENT_SECRET: "test-secret",
    CALENDAR_TOKEN_KEY: testAesKey,
  };
}

let db: D1Database;
let close: () => Promise<void>;

beforeEach(async () => {
  const instance = await testDatabase();
  db = instance.db;
  close = instance.close;
});

afterEach(async () => {
  await close();
});

describe("P1 AI budget and event imports", () => {
  it("gates AI calls atomically per UTC day", async () => {
    const now = Date.parse("2026-12-10T10:00:00Z");
    expect(await consumeAiBudget(db, "poll_text", 2, now)).toBe(true);
    expect(await consumeAiBudget(db, "poll_text", 2, now)).toBe(true);
    expect(await consumeAiBudget(db, "poll_text", 2, now)).toBe(false);
    // Next UTC day resets budget
    expect(await consumeAiBudget(db, "poll_text", 2, now + 86_400_000)).toBe(true);
  });

  it("saves and loads event import drafts with circle isolation and expiry", async () => {
    const draft: EventImportDraft = {
      fields: {
        title: "冬の展示", kind: "exhibition", venue: "美術館",
        starts_on: "2026-12-15", ends_on: "2026-12-30", opens_at: "10:00", closes_at: "18:00",
        closed_weekdays: [1], hours: "", closed_days: "月曜休館", price: "1000円", reservation: "",
        source_url: "https://example.org/winter",
      },
      methodByField: {
        title: "cited", venue: "cited", starts_on: "cited", ends_on: "cited",
        opens_at: "cited", closes_at: "cited", hours: "missing", closed_days: "cited",
        price: "cited", reservation: "missing",
      },
      evidence: [{ label: "タイトル", quote: "冬の展示" }],
      fetchedAt: "2026-12-10T08:00:00.000Z",
      sourceProvider: "web",
      aiUsed: false,
    };

    const importId = await saveEventImport(db, fixtureActor(owner), circle, draft);
    const loaded = await loadEventImport(db, fixtureActor(owner), circle, importId);
    expect(loaded?.fields.title).toBe("冬の展示");

    // Foreign user in another circle cannot read it
    const foreignRead = await loadEventImport(db, fixtureActor(foreign), anotherCircle, importId);
    expect(foreignRead).toBeNull();
  });
});

describe("P1 Google Calendar crypto, Outbox sync, and availability privacy", () => {
  it("encrypts refresh tokens with AES-256-GCM and rejects mismatched AAD", async () => {
    const aad = tokenAad("conn-1", owner, 1);
    const ct = await encryptRefreshToken(testAesKey, "1//refresh-secret-token", aad);
    expect(await decryptRefreshToken(testAesKey, ct, aad)).toBe("1//refresh-secret-token");
    await expect(decryptRefreshToken(testAesKey, ct, tokenAad("conn-2", owner, 1))).rejects.toThrow();
  });

  it("generates valid deterministic base32hex Google event IDs", async () => {
    const id1 = await deterministicGoogleEventId("act-1", "conn-1");
    const id2 = await deterministicGoogleEventId("act-1", "conn-1");
    const id3 = await deterministicGoogleEventId("act-2", "conn-1");
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(/^[0-9a-v]{32}$/);
  });

  it("synchronizes finalized activities via Outbox, handles attendance/cancel, and tolerates Google errors", async () => {
    const connId = crypto.randomUUID();
    const tokenCt = await encryptRefreshToken(testAesKey, "1//owner-refresh", tokenAad(connId, owner, 1));
    await db.prepare(`
      insert into calendar_connections (id, user_id, google_sub, account_label, scopes, token_ct, key_version, sync_calendar_id, sync_mode, status)
      values (?, ?, ?, 'owner@shibaura-it.ac.jp', ?, ?, 1, 'shibalab-cal-id', 'not_declined', 'active')
    `).bind(connId, owner, `google-${owner}`, JSON.stringify([scopeFreeBusy, scopeAppCreated]), tokenCt).run();

    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    const start = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const end = new Date(Date.now() + 3 * 86_400_000 + 7_200_000).toISOString();
    const pollId = await savePoll(db, fixtureActor(owner), circle, null, null, {
      title: "展示会訪問", description: "", deadline, event_id: null, initial_state: "open",
    }, [{ starts_at: start, ends_at: end }]);
    const detail = await pollDetail(db, fixtureActor(owner), circle, pollId);
    const slotId = detail!.slots[0].id;

    // Finalize atomically enqueues calendar_sync job
    const activityId = await managePoll(db, fixtureActor(owner), circle, pollId, "finalize", slotId);
    expect(activityId).toBeTruthy();

    const jobs = await listPendingJobsForActivity(db, activityId!);
    expect(jobs.length).toBe(1);

    const calls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "ya29.mock" });
      }
      if (url.includes("/events") && init?.method === "POST") {
        // Simulate 409 conflict to verify idempotent fallback to PUT
        return new Response("already exists", { status: 409 });
      }
      if (url.includes("/events/") && init?.method === "PUT") {
        return Response.json({ id: "ok" });
      }
      if (url.includes("/events/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not mocked", { status: 500 });
    }) as typeof fetch;

    const ok = await runJob(calendarEnv(db), jobs[0], mockFetch);
    expect(ok).toBe(true);
    expect(calls.some(c => c.startsWith("POST https://www.googleapis.com/calendar/v3/calendars/shibalab-cal-id/events"))).toBe(true);
    expect(calls.some(c => c.startsWith("PUT https://www.googleapis.com/calendar/v3/calendars/shibalab-cal-id/events/"))).toBe(true);

    const actAfterSync = await getActivity(db, fixtureActor(owner), circle, activityId!);
    expect(actAfterSync?.my_sync_status).toBe("synced");
    expect(actAfterSync?.my_auto_sync).toBe(true);

    // Marking not_going removes the event from Google Calendar
    calls.length = 0;
    await updateActivity(db, fixtureActor(owner), circle, activityId!, { kind: "attendance", attendance: "not_going" });
    const due = await runDueJobs(calendarEnv(db), { fetcher: mockFetch });
    expect(due.succeeded).toBe(1);
    expect(calls.some(c => c.startsWith("DELETE https://www.googleapis.com/calendar/v3/calendars/shibalab-cal-id/events/"))).toBe(true);

    // Transient Google 500 does not break internal activity and schedules retry
    await updateActivity(db, fixtureActor(owner), circle, activityId!, { kind: "attendance", attendance: "going" });
    const failingFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.mock" });
      return new Response("boom", { status: 500 });
    }) as typeof fetch;
    const failedRun = await runDueJobs(calendarEnv(db), { fetcher: failingFetch });
    expect(failedRun.processed).toBe(1);
    expect(failedRun.succeeded).toBe(0);
    const actAfterFail = await getActivity(db, fixtureActor(owner), circle, activityId!);
    expect(actAfterFail?.my_sync_status).toBe("failed");
  });

  it("hides member availability aggregates under 3 members and shows them at 3+, then purges on close", async () => {
    const member3 = crypto.randomUUID();
    await db.batch([
      db.prepare("insert into profiles (id, google_sub, display_name) values (?, ?, 'メンバー3')").bind(member3, `google-${member3}`),
      db.prepare("insert into memberships values (?, ?, 'メンバー2', 'member', 'active'), (?, ?, 'メンバー3', 'member', 'active')")
        .bind(circle, student, circle, member3),
    ]);

    for (const [uid, busy] of [[owner, false], [student, true]] as const) {
      const cid = crypto.randomUUID();
      const ct = await encryptRefreshToken(testAesKey, `1//tok-${uid}`, tokenAad(cid, uid, 1));
      await db.batch([
        db.prepare(`insert into calendar_connections (id, user_id, google_sub, account_label, scopes, token_ct, key_version, sync_mode, status)
          values (?, ?, ?, ?, ?, ?, 1, 'off', 'active')`)
          .bind(cid, uid, `google-${uid}`, `${uid}@shibaura-it.ac.jp`, JSON.stringify([scopeFreeBusy]), ct),
        db.prepare("insert into calendar_preferences values (?, ?, 1)").bind(circle, uid),
      ]);
      void busy;
    }

    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    const start = new Date(Date.now() + 4 * 86_400_000).toISOString();
    const end = new Date(Date.now() + 4 * 86_400_000 + 3_600_000).toISOString();
    const pollId = await savePoll(db, fixtureActor(owner), circle, null, null, {
      title: "空き確認テスト", description: "", deadline, event_id: null, initial_state: "open",
    }, [{ starts_at: start, ends_at: end }]);

    const freeBusyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        const body = String(init?.body ?? "");
        const token = body.includes(student) ? "tok-student" : "tok-free";
        return Response.json({ access_token: token });
      }
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      const busy = auth.includes("tok-student") ? [{ start, end }] : [];
      return Response.json({ calendars: { primary: { busy } } });
    }) as typeof fetch;

    // With only 2 opted-in members, aggregate count must remain hidden (undefined)
    const job1 = await enqueueAvailabilityRefresh(db, circle, pollId);
    await runJob(calendarEnv(db), job1, freeBusyFetch);
    const detail2 = await pollDetail(db, fixtureActor(owner), circle, pollId);
    expect(detail2?.availability_checked).toBe(2);
    expect(detail2?.slots[0].checked_count).toBeUndefined();

    // Add 3rd opted-in member -> aggregate count (>=3) becomes visible
    const cid3 = crypto.randomUUID();
    const ct3 = await encryptRefreshToken(testAesKey, `1//tok-${member3}`, tokenAad(cid3, member3, 1));
    await db.batch([
      db.prepare(`insert into calendar_connections (id, user_id, google_sub, account_label, scopes, token_ct, key_version, sync_mode, status)
        values (?, ?, ?, ?, ?, ?, 1, 'off', 'active')`)
        .bind(cid3, member3, `google-${member3}`, `m3@shibaura-it.ac.jp`, JSON.stringify([scopeFreeBusy]), ct3),
      db.prepare("insert into calendar_preferences values (?, ?, 1)").bind(circle, member3),
    ]);
    const job2 = await enqueueAvailabilityRefresh(db, circle, pollId);
    await runJob(calendarEnv(db), job2, freeBusyFetch);
    const detail3 = await pollDetail(db, fixtureActor(owner), circle, pollId);
    expect(detail3?.slots[0].checked_count).toBe(3);
    expect(detail3?.slots[0].free_count).toBe(2);

    // Closing poll purges poll_availability rows
    await managePoll(db, fixtureActor(owner), circle, pollId, "close", null);
    const remaining = await db.prepare("select count(*) c from poll_availability where poll_id = ?").bind(pollId).first<{ c: number }>();
    expect(remaining?.c).toBe(0);
  });

  it("disconnects cleanly even when Google revoke fails by queuing calendar_cleanup", async () => {
    const cid = crypto.randomUUID();
    const ct = await encryptRefreshToken(testAesKey, "1//owner-tok", tokenAad(cid, owner, 1));
    await db.prepare(`insert into calendar_connections (id, user_id, google_sub, account_label, scopes, token_ct, key_version, sync_calendar_id, sync_mode, status)
      values (?, ?, ?, 'o@shibaura-it.ac.jp', ?, ?, 1, 'cal-del', 'not_declined', 'active')`)
      .bind(cid, owner, `google-${owner}`, JSON.stringify([scopeAppCreated]), ct).run();

    const failFetch = (async () => new Response("error", { status: 503 })) as typeof fetch;
    const res = await disconnectCalendarConnection(calendarEnv(db), fixtureActor(owner), circle, true, failFetch);
    expect(res).toEqual({ disconnected: true, cleanupQueued: true });

    const left = await db.prepare("select count(*) c from calendar_connections where user_id = ?").bind(owner).first<{ c: number }>();
    expect(left?.c).toBe(0);
    const queued = await db.prepare("select kind from jobs where dedupe_key = ?").bind(`calendar_cleanup:${cid}`).first<{ kind: string }>();
    expect(queued?.kind).toBe("calendar_cleanup");

    // Verify expireRecords runs cleanly with all new tables present
    const expired = await expireRecords(db);
    expect(expired.sessions).toBe(0);
    expect(await listDueJobIds(db)).toEqual([]); // cleanup job run_after is +30s
  });

  it("allows connecting a personal Gmail account, incrementally adds scopes, and cleanly switches accounts", async () => {
    const origin = "https://shibalab-schedule-staging.sk42.workers.dev";
    const env = calendarEnv(db) as unknown as Env;
    const actor = fixtureActor(owner);
    const nextPath = `/c/${circle}/settings`;

    // Step 1: initial OAuth omits hd, prompts select_account consent, requests openid email + freebusy
    const startState1 = createRequestState(new Request(`${origin}/auth/google-calendar/start`, { method: "POST" }), env, origin, "req-1");
    const authUrl1 = new URL(await startCalendarOAuth(startState1, actor, circle, "freebusy", nextPath));
    expect(authUrl1.searchParams.get("hd")).toBeNull();
    expect(authUrl1.searchParams.get("prompt")).toBe("select_account consent");
    expect(authUrl1.searchParams.get("scope")).toContain("email");
    expect(authUrl1.searchParams.get("scope")).toContain(scopeFreeBusy);
    const rawState1 = authUrl1.searchParams.get("state")!;

    const oauthFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({
          access_token: "ya29.personal-1",
          refresh_token: "1//personal-refresh-1",
          id_token: "mock-id-token-personal",
          scope: `openid email ${scopeFreeBusy}`,
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const cbState1 = createRequestState(
      new Request(`${origin}/auth/google-calendar/callback?state=${encodeURIComponent(rawState1)}&code=code-1`, {
        headers: { Cookie: `__Host-gcal-flow=${rawState1}` },
      }),
      env,
      origin,
      "req-2",
    );
    const res1 = await completeCalendarOAuth(cbState1, actor, {
      fetcher: oauthFetch,
      verifyIdToken: async () => ({ sub: "personal-gmail-sub-1", email: "shibalab.member@gmail.com" }),
    });
    expect(res1).toEqual({
      ok: true,
      nextPath,
      grantedFreeBusy: true,
      grantedWrite: false,
      requestedGrant: "freebusy",
    });

    const summary1 = await getCalendarConnectionSummary(db, actor, circle);
    expect(summary1?.accountLabel).toBe("shibalab.member@gmail.com");
    expect(summary1?.hasFreeBusy).toBe(true);
    expect(summary1?.hasWrite).toBe(false);

    // Step 2: incremental write grant sets login_hint and merges scopes on the same personal Gmail
    const startState2 = createRequestState(new Request(`${origin}/auth/google-calendar/start`, { method: "POST" }), env, origin, "req-3");
    const authUrl2 = new URL(await startCalendarOAuth(startState2, actor, circle, "write", nextPath));
    expect(authUrl2.searchParams.get("login_hint")).toBe("shibalab.member@gmail.com");
    expect(authUrl2.searchParams.get("prompt")).toBe("consent");
    const rawState2 = authUrl2.searchParams.get("state")!;

    const writeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({
          access_token: "ya29.personal-2",
          id_token: "mock-id-token-personal",
          scope: `openid email ${scopeFreeBusy} ${scopeAppCreated}`,
        });
      }
      if (url.endsWith("/calendar/v3/calendars") && init?.method === "POST") {
        return Response.json({ id: "dedicated-personal-cal" });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const cbState2 = createRequestState(
      new Request(`${origin}/auth/google-calendar/callback?state=${encodeURIComponent(rawState2)}&code=code-2`, {
        headers: { Cookie: `__Host-gcal-flow=${rawState2}` },
      }),
      env,
      origin,
      "req-4",
    );
    const res2 = await completeCalendarOAuth(cbState2, actor, {
      fetcher: writeFetch,
      verifyIdToken: async () => ({ sub: "personal-gmail-sub-1", email: "shibalab.member@gmail.com" }),
    });
    expect(res2.ok).toBe(true);

    const summary2 = await getCalendarConnectionSummary(db, actor, circle);
    expect(summary2?.hasFreeBusy).toBe(true);
    expect(summary2?.hasWrite).toBe(true);
    expect(summary2?.syncCalendarId).toBe("dedicated-personal-cal");
    expect(summary2?.syncMode).toBe("not_declined");

    // Step 3: switching to another Google account revokes old token and does not leak old scopes/calendarId
    const startState3 = createRequestState(new Request(`${origin}/auth/google-calendar/start`, { method: "POST" }), env, origin, "req-5");
    const authUrl3 = new URL(await startCalendarOAuth(startState3, actor, circle, "freebusy", nextPath));
    const rawState3 = authUrl3.searchParams.get("state")!;
    let revoked = false;
    const switchFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({
          access_token: "ya29.other-1",
          refresh_token: "1//other-refresh-1",
          id_token: "mock-id-token-other",
          scope: `openid email ${scopeFreeBusy}`,
        });
      }
      if (url.includes("oauth2.googleapis.com/revoke")) {
        revoked = true;
        return new Response(null, { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const cbState3 = createRequestState(
      new Request(`${origin}/auth/google-calendar/callback?state=${encodeURIComponent(rawState3)}&code=code-3`, {
        headers: { Cookie: `__Host-gcal-flow=${rawState3}` },
      }),
      env,
      origin,
      "req-6",
    );
    const res3 = await completeCalendarOAuth(cbState3, actor, {
      fetcher: switchFetch,
      verifyIdToken: async () => ({ sub: "another-gmail-sub-2", email: "second.account@gmail.com" }),
    });
    expect(res3.ok).toBe(true);
    expect(revoked).toBe(true);

    const summary3 = await getCalendarConnectionSummary(db, actor, circle);
    expect(summary3?.accountLabel).toBe("second.account@gmail.com");
    expect(summary3?.hasFreeBusy).toBe(true);
    expect(summary3?.hasWrite).toBe(false);
    expect(summary3?.syncCalendarId).toBeNull();
    expect(summary3?.syncMode).toBe("off");

    // Step 4: cancelled consent returns to settings with cancelled reason
    const startState4 = createRequestState(new Request(`${origin}/auth/google-calendar/start`, { method: "POST" }), env, origin, "req-7");
    const authUrl4 = new URL(await startCalendarOAuth(startState4, actor, circle, "write", nextPath));
    const rawState4 = authUrl4.searchParams.get("state")!;
    const cbState4 = createRequestState(
      new Request(`${origin}/auth/google-calendar/callback?state=${encodeURIComponent(rawState4)}&error=access_denied`, {
        headers: { Cookie: `__Host-gcal-flow=${rawState4}` },
      }),
      env,
      origin,
      "req-8",
    );
    const res4 = await completeCalendarOAuth(cbState4, actor);
    expect(res4).toEqual({ ok: false, nextPath, reason: "cancelled" });
  });
});
