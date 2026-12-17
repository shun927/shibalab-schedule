import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getActivity, updateActivity } from "../../app/lib/activities.server";
import { listFeedback, submitFeedback } from "../../app/lib/feedback.server";
import { calendarWindow } from "../../app/lib/calendar.server";
import { listEvents, saveEvent } from "../../app/lib/events.server";
import { acceptInvite, activeMembership, createInvite, revokeInvite, updateMember } from "../../app/lib/members.server";
import { guestMemberLink, guestPoll, pollDetail } from "../../app/lib/poll-read.server";
import { managePoll, savePoll } from "../../app/lib/poll-write.server";
import { expireRecords } from "../../app/lib/retention.server";
import { createRequestState } from "../../app/lib/request.server";
import { sessionUser, startDevSession } from "../../app/lib/session.server";
import { guestVote, memberVote } from "../../app/lib/vote.server";
import { anotherCircle, circle, fixtureActor, foreign, owner, student, testDatabase } from "../support/database";

const admin = fixtureActor(owner);
const learner = fixtureActor(student);
const outsider = fixtureActor(foreign);
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const pollInput = () => ({ title: "展示の訪問", description: "公開用", deadline: later(24), event_id: null, initial_state: "open" as const });
const proposedDates = () => [{ starts_at: later(48), ends_at: later(49) }, { starts_at: later(50), ends_at: later(51) }];
const hash = (letter: string) => letter.repeat(64);
const exhibition = { kind: "exhibition" as const, venue: "", price: "", hours: "", closed_days: "",
  opens_at: null, closes_at: null, closed_weekdays: [], reservation: "", source_url: "" };

let environment: Awaited<ReturnType<typeof testDatabase>>;
let db: D1Database;

beforeAll(async () => { environment = await testDatabase(); db = environment.db; }, 30_000);
afterAll(async () => { await environment?.close(); });

async function newActor() {
  const actor = fixtureActor(crypto.randomUUID());
  await db.batch([
    db.prepare("insert into profiles (id, google_sub, display_name) values (?, ?, '学生')").bind(actor.id, `google-${actor.id}`),
    db.prepare("insert into sessions values (?, ?, 'shibalab.test', ?)").bind(actor.sessionHash, actor.id, Date.parse(later(24))),
  ]);
  return actor;
}

async function newActiveMember() {
  const actor = await newActor();
  await db.prepare("insert into memberships values (?, ?, '学生', 'member', 'active')").bind(circle, actor.id).run();
  return actor;
}

describe("P0 with D1 migrations", () => {
  it("restricts feedback to active senders and same-circle administrators", async () => {
    const sender = await newActiveMember();
    const before = Number.MAX_SAFE_INTEGER;
    await expect(submitFeedback(db, sender, circle, "  ")).rejects.toMatchObject({ status: 400 });
    await expect(submitFeedback(db, sender, circle, "長".repeat(2001))).rejects.toMatchObject({ status: 400 });
    await expect(submitFeedback(db, sender, anotherCircle, "別")).rejects.toThrow();
    for (let i = 1; i <= 5; i++) await submitFeedback(db, sender, circle, " 提案 " + i);
    await expect(submitFeedback(db, sender, circle, "連投")).rejects.toMatchObject({ status: 429 });
    expect((await listFeedback(db, sender, circle, before)).items).toEqual([]);
    expect((await listFeedback(db, fixtureActor(foreign), circle, before)).items).toEqual([]);
    const inbox = await listFeedback(db, admin, circle, before);
    expect(inbox.items).toHaveLength(5);
    expect(inbox.items[0]).toMatchObject({ body: "提案 5", display_name: "学生" });
  });

  it("consumes the final invitation only once, activates the member immediately, and blocks suspended or pending accounts", async () => {
    await expect(activeMembership(db, learner, circle)).resolves.toBeNull();
    await expect(listEvents(db, outsider, circle)).resolves.toEqual([]);
    await expect(createInvite(db, outsider, circle, hash("b"), 7, 1)).rejects.toMatchObject({ status: 403 });
    await createInvite(db, admin, circle, hash("a"), 7, 1);
    const attempts = await Promise.allSettled([
      acceptInvite(db, learner, hash("a"), "学生"), acceptInvite(db, outsider, hash("a"), "訪問者"),
    ]);
    expect(attempts.map(attempt => attempt.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.prepare("select uses from invites where token_hash = ?").bind(hash("a")).first("uses")).toBe(1);
    const selected = attempts[0].status === "fulfilled" ? learner : outsider;
    const expectedName = attempts[0].status === "fulfilled" ? "学生" : "訪問者";
    await expect(acceptInvite(db, selected, hash("a"), "再送")).resolves.toBe(circle);
    expect(await db.prepare("select uses from invites where token_hash = ?").bind(hash("a")).first("uses")).toBe(1);
    await expect(activeMembership(db, selected, circle)).resolves.toMatchObject({
      status: "active", role: "member", display_name: expectedName,
    });
    await updateMember(db, admin, circle, selected.id, "suspended", "member");
    await expect(activeMembership(db, selected, circle)).resolves.toBeNull();

    // Even with a fresh invite that still has remaining uses, suspended and pending members cannot reactivate themselves.
    await createInvite(db, admin, circle, hash("f"), 7, 5);
    await expect(acceptInvite(db, selected, hash("f"), "再参加")).resolves.toBeNull();
    await expect(activeMembership(db, selected, circle)).resolves.toBeNull();
    expect(await db.prepare("select uses from invites where token_hash = ?").bind(hash("f")).first("uses")).toBe(0);
    await expect(createInvite(db, selected, circle, hash("b"), 7, 1)).rejects.toMatchObject({ status: 403 });

    // Existing pending memberships remain blocked until an admin activates them, even with an unused invite.
    const legacyPending = await newActor();
    await db.prepare("insert into memberships (circle_id, user_id, display_name, role, status) values (?, ?, '保留中', 'member', 'pending')")
      .bind(circle, legacyPending.id).run();
    await expect(acceptInvite(db, legacyPending, hash("f"), "別名")).resolves.toBeNull();
    await expect(activeMembership(db, legacyPending, circle)).resolves.toBeNull();
    expect(await db.prepare("select uses from invites where token_hash = ?").bind(hash("f")).first("uses")).toBe(0);
    await updateMember(db, admin, circle, legacyPending.id, "active", "member");
    await expect(activeMembership(db, legacyPending, circle)).resolves.toMatchObject({ status: "active", display_name: "保留中" });

    // Revoked and expired invites reject POST acceptance and record invite codes in audit_logs.
    const newcomer = await newActor();
    await revokeInvite(db, admin, circle, hash("f").slice(0, 12));
    await expect(acceptInvite(db, newcomer, hash("f"), "失効後")).rejects.toMatchObject({ reason: "invalid_invite", status: 400 });
    await db.prepare("insert into invites (circle_id, token_hash, expires_at, max_uses) values (?, ?, ?, 5)")
      .bind(circle, hash("e"), Date.now() - 1000).run();
    await expect(acceptInvite(db, newcomer, hash("e"), "期限切れ")).rejects.toMatchObject({ reason: "invalid_invite", status: 400 });
    const inviteLogs = await db.prepare(`select operation, target_id from audit_logs
      where circle_id = ? and operation in ('invite_created', 'invite_accepted', 'invite_revoked')
      order by id`).bind(circle).all<{ operation: string; target_id: string | null }>();
    expect(inviteLogs.results).toEqual([
      { operation: "invite_created", target_id: hash("a").slice(0, 12) },
      { operation: "invite_accepted", target_id: hash("a").slice(0, 12) },
      { operation: "invite_created", target_id: hash("f").slice(0, 12) },
      { operation: "invite_revoked", target_id: hash("f").slice(0, 12) },
    ]);
  });

  it("preserves private edits, rolls back invalid votes, and excludes retired options", async () => {
    const dates = proposedDates();
    const input = pollInput();
    const id = await savePoll(db, admin, circle, null, null, input, dates);
    const share = hash("b");
    const edit = hash("c");
    await managePoll(db, admin, circle, id, "share", share);
    const slots = (await guestPoll(db, share, null))!.slots;
    await guestVote(db, share, edit, "ゲスト", { [slots[0].id]: "yes" });
    await guestVote(db, share, edit, "ゲスト", { [slots[0].id]: "maybe" });
    await expect(guestVote(db, share, edit, "上書き不可", { [crypto.randomUUID()]: "yes" })).rejects.toMatchObject({ reason: "invalid_votes" });
    await expect(guestPoll(db, share, null)).resolves.toMatchObject({ name: null, votes: {} });
    await expect(guestPoll(db, share, edit)).resolves.toMatchObject({ name: "ゲスト", votes: { [slots[0].id]: "maybe" } });
    await expect(guestMemberLink(db, admin.id, share)).resolves.toEqual({ displayName: "サークル管理者", href: `/c/${circle}/polls/${id}` });
    await expect(guestMemberLink(db, outsider.id, share)).resolves.toBeNull();
    await savePoll(db, admin, circle, id, 1, input, [dates[1], { starts_at: later(55), ends_at: later(56) }]);
    await expect(savePoll(db, admin, circle, id, 1, input, dates)).rejects.toMatchObject({ reason: "poll_changed" });
    await expect(guestPoll(db, share, edit)).resolves.toMatchObject({ votes: {} });
    await expect(guestVote(db, share, edit, "ゲスト", { [slots[0].id]: "yes" })).rejects.toMatchObject({ reason: "invalid_votes" });
    const detail = await pollDetail(db, admin, circle, id);
    await managePoll(db, admin, circle, id, "invalidate_guest", detail!.guest_respondents[0].id);
    await expect(guestVote(db, share, edit, "ゲスト", { [slots[1].id]: "yes" })).rejects.toMatchObject({ reason: "response_unavailable" });
    await managePoll(db, admin, circle, id, "unshare", null);
    await expect(guestPoll(db, share, null)).resolves.toBeNull();
    await expect(guestMemberLink(db, admin.id, share)).resolves.toBeNull();
  });

  it("serializes concurrent finalization and refuses votes once a poll is finalized", async () => {
    const id = await savePoll(db, admin, circle, null, null, pollInput(), proposedDates());
    const share = hash("d");
    const edit = hash("e");
    await managePoll(db, admin, circle, id, "share", share);
    const slots = (await guestPoll(db, share, null))!.slots;
    const updates = await Promise.allSettled([
      managePoll(db, admin, circle, id, "finalize", slots[0].id),
      managePoll(db, admin, circle, id, "finalize", slots[1].id),
      guestVote(db, share, edit, "ゲスト", { [slots[0].id]: "yes" }),
    ]);
    expect(updates.slice(0, 2).filter(update => update.status === "fulfilled")).toHaveLength(1);
    const activity = await db.prepare("select id, slot_id from activities where poll_id = ?").bind(id).all<{ id: string; slot_id: string }>();
    expect(activity.results).toHaveLength(1);
    await expect(managePoll(db, admin, circle, id, "finalize", activity.results[0].slot_id)).resolves.toBe(activity.results[0].id);
    await expect(guestVote(db, share, edit, "ゲスト", { [slots[0].id]: "maybe" })).rejects.toMatchObject({ reason: "poll_closed" });
    await expect(memberVote(db, admin, circle, id, { [slots[0].id]: "yes" })).rejects.toMatchObject({ reason: "poll_closed" });
    expect(await db.prepare("select count(*) n from write_guards").first("n")).toBe(0);
  });

  it("keeps a retired option out of tallies and stops guest writes during concurrent edits and unsharing", async () => {
    const dates = proposedDates();
    const input = pollInput();
    const id = await savePoll(db, admin, circle, null, null, input, dates);
    const share = hash("6");
    const edit = hash("7");
    await managePoll(db, admin, circle, id, "share", share);
    const slots = (await guestPoll(db, share, null))!.slots;
    const [change] = await Promise.allSettled([
      savePoll(db, admin, circle, id, 1, input, [dates[1]]),
      guestVote(db, share, edit, "ゲスト", { [slots[0].id]: "yes" }),
    ]);
    expect(change.status).toBe("fulfilled");
    await expect(pollDetail(db, admin, circle, id)).resolves.toMatchObject({
      guest_count: 0, slots: [{ id: slots[1].id, yes: 0 }],
    });
    const [unshare] = await Promise.allSettled([
      managePoll(db, admin, circle, id, "unshare", null),
      guestVote(db, share, edit, "ゲスト", { [slots[1].id]: "yes" }),
    ]);
    expect(unshare.status).toBe("fulfilled");
    await expect(guestPoll(db, share, edit)).resolves.toBeNull();
    await expect(guestVote(db, share, edit, "ゲスト", { [slots[1].id]: "no" })).rejects.toMatchObject({ reason: "poll_closed" });
  });

  it("keeps drafts private and cleans up only old guest answers and expired sessions", async () => {
    await db.prepare("insert into memberships values (?, ?, '学生', 'member', 'active') on conflict do update set status = 'active'")
      .bind(circle, student).run();
    const id = await savePoll(db, admin, circle, null, null, { ...pollInput(), initial_state: "draft" }, proposedDates());
    await expect(pollDetail(db, learner, circle, id)).resolves.toBeNull();
    await managePoll(db, admin, circle, id, "open", null);
    await expect(pollDetail(db, learner, circle, id)).resolves.toMatchObject({ state: "open", can_manage: false });
    await db.batch([
      db.prepare("update poll_slots set starts_at = starts_at - ?, ends_at = ends_at - ? where poll_id = ?")
        .bind(94 * 86_400_000, 94 * 86_400_000, id),
      db.prepare("insert into poll_respondents (id, circle_id, poll_id, guest_name, edit_hash) values (?, ?, ?, '古いゲスト', ?)")
        .bind(crypto.randomUUID(), circle, id, hash("9")),
      db.prepare("insert into poll_respondents (id, circle_id, poll_id, user_id) values (?, ?, ?, ?)").bind(crypto.randomUUID(), circle, id, owner),
      db.prepare("insert into sessions values (?, ?, 'shibalab.test', ?)").bind(hash("0"), student, Date.now() - 1000),
    ]);
    await expect(expireRecords(db, { guests: false })).resolves.toEqual({ sessions: 1, guestResponses: 0 });
    await expect(expireRecords(db)).resolves.toEqual({ sessions: 0, guestResponses: 1 });
    expect(await db.prepare("select user_id from poll_respondents where poll_id = ?").bind(id).first("user_id")).toBe(owner);
    await expect(activeMembership(db, { id: student, sessionHash: hash("0") }, circle)).resolves.toBeNull();
  });

  it("uses JST month boundaries and rejects a member from another circle", async () => {
    const add = (title: string, starts_on: string, ends_before: string, deadline: string | null = null) =>
      saveEvent(db, admin, circle, null, { ...exhibition, title, starts_on, ends_before, deadline });
    await add("前月のみ", "2026-11-01", "2026-12-01", "2026-11-30T14:59:59Z");
    await add("開始日と重なる", "2026-11-30", "2026-12-02");
    await add("日本時間で当月の締切", "2026-11-01", "2026-11-02", "2026-11-30T15:00:00Z");
    await add("翌月のみ", "2027-01-01", "2027-01-02", "2026-12-31T15:00:00Z");
    const result = await calendarWindow(db, admin, circle, "2026-12-01", "2027-01-01");
    expect(result.events.map(event => event.title)).toEqual(["日本時間で当月の締切", "開始日と重なる"]);
    await expect(calendarWindow(db, admin, anotherCircle, "2026-12-01", "2027-01-01"))
      .resolves.toEqual({ events: [], polls: [], activities: [] });
  });

  it("extends only the current guest link when the poll deadline is extended", async () => {
    const input = pollInput();
    const dates = proposedDates();
    const id = await savePoll(db, admin, circle, null, null, input, dates);
    const previous = hash("1");
    const current = hash("2");
    await managePoll(db, admin, circle, id, "share", previous);
    await managePoll(db, admin, circle, id, "share", current);
    const expires = (token: string) => db.prepare("select expires_at from poll_share_links where token_hash = ?").bind(token).first("expires_at");
    const sevenDays = 7 * 86_400_000;
    expect(await expires(current)).toBe(Date.parse(input.deadline) + sevenDays);

    const deadline = later(36);
    await savePoll(db, admin, circle, id, 1, { ...input, deadline }, dates);
    expect(await expires(previous)).toBe(Date.parse(input.deadline) + sevenDays);
    expect(await expires(current)).toBe(Date.parse(deadline) + sevenDays);
    await expect(guestPoll(db, previous, null)).resolves.toBeNull();
    await expect(guestPoll(db, current, null)).resolves.toMatchObject({ deadline, accepting: true });
  });

  it("revalidates a candidate against the event's current dates, closing days, and hours before finalization", async () => {
    const day = (offset: number) => later(24 * offset + 9).slice(0, 10);
    const firstDay = day(3);
    const secondDay = day(4);
    const input = { ...exhibition, title: "会期変更のある展示", starts_on: firstDay, ends_before: day(5), deadline: null };
    const event = await saveEvent(db, admin, circle, null, input);
    const id = await savePoll(db, admin, circle, null, null, { ...pollInput(), event_id: event }, [
      { starts_at: `${firstDay}T01:00:00Z`, ends_at: `${firstDay}T02:00:00.001Z` },
      { starts_at: `${secondDay}T03:00:00Z`, ends_at: `${secondDay}T04:00:00Z` },
    ]);
    const [first, second] = (await pollDetail(db, admin, circle, id))!.slots;
    const weekday = new Date(`${firstDay}T00:00:00Z`).getUTCDay() || 7;
    const invalidatingEdits = [
      { starts_on: secondDay },
      { closed_weekdays: [weekday] },
      { opens_at: "09:00", closes_at: "11:00" },
      { opens_at: "11:00", closes_at: "17:00", venue: "変更後の会場" },
    ];
    for (const edit of invalidatingEdits) {
      await saveEvent(db, admin, circle, event, { ...input, ...edit });
      await expect(managePoll(db, admin, circle, id, "finalize", first.id))
        .rejects.toMatchObject({ reason: "outside_event_window", status: 400 });
      await expect(pollDetail(db, admin, circle, id)).resolves.toMatchObject({ state: "open", activity_id: null, version: 1 });
    }
    const activity = (await managePoll(db, admin, circle, id, "finalize", second.id))!;
    await expect(getActivity(db, admin, circle, activity)).resolves.toMatchObject({ event_id: event, venue: "変更後の会場" });
    await expect(updateActivity(db, admin, circle, activity, {
      kind: "move", start: `${secondDay}T02:00:00Z`, end: `${secondDay}T08:00:00.001Z`,
    })).rejects.toMatchObject({ reason: "outside_event_window", status: 400 });
  });

  it("revalidates draft poll slots and deadline before opening", async () => {
    const day = (offset: number) => later(24 * offset + 9).slice(0, 10);
    const firstDay = day(3);
    const input = { ...exhibition, title: "下書き確認用の展示", starts_on: firstDay, ends_before: day(5),
      opens_at: "09:00", closes_at: "17:00", deadline: null };
    const event = await saveEvent(db, admin, circle, null, input);
    const draftId = await savePoll(db, admin, circle, null, null,
      { ...pollInput(), event_id: event, initial_state: "draft" },
      [{ starts_at: `${firstDay}T00:00:00Z`, ends_at: `${firstDay}T01:00:00Z` }]); // 09:00-10:00 JST
    await saveEvent(db, admin, circle, event, { ...input, opens_at: "11:00" });
    await expect(managePoll(db, admin, circle, draftId, "open", null))
      .rejects.toMatchObject({ reason: "outside_event_window", status: 400 });
    await expect(pollDetail(db, admin, circle, draftId)).resolves.toMatchObject({ state: "draft" });

    await saveEvent(db, admin, circle, event, { ...input, opens_at: "09:00" });
    await db.prepare("update polls set deadline = ? where id = ?").bind(Date.now() - 1000, draftId).run();
    await expect(managePoll(db, admin, circle, draftId, "open", null))
      .rejects.toMatchObject({ reason: "invalid_slots", status: 400 });
  });

  it("counts votes from newly invited members, includes older ballots, and excludes suspended members", async () => {
    const respondent = await newActor();
    const id = await savePoll(db, admin, circle, null, null, pollInput(), proposedDates());
    const initial = (await pollDetail(db, admin, circle, id))!;
    const [first, second] = initial.slots;
    await createInvite(db, admin, circle, hash("3"), 7, 1);
    await expect(acceptInvite(db, respondent, hash("3"), "新メンバー")).resolves.toBe(circle);
    await expect(memberVote(db, respondent, circle, id, { [crypto.randomUUID()]: "yes" }))
      .rejects.toMatchObject({ reason: "invalid_votes" });
    const participant = () => db.prepare("select user_id from poll_participants where poll_id = ? and user_id = ?")
      .bind(id, respondent.id).first("user_id");
    expect(await participant()).toBeNull();

    await managePoll(db, admin, circle, id, "share", hash("4"));
    await guestVote(db, hash("4"), hash("5"), "ゲスト", { [first.id]: "yes" });
    await memberVote(db, respondent, circle, id, { [first.id]: "yes", [second.id]: "no" });
    expect(await participant()).toBe(respondent.id);
    const counted = { member_total: initial.member_total + 1, member_answered: 1, guest_count: 1,
      slots: [{ id: first.id, yes: 2, unanswered: initial.member_total }, { id: second.id, no: 1, unanswered: initial.member_total }] };
    await expect(pollDetail(db, admin, circle, id)).resolves.toMatchObject(counted);

    await db.prepare("delete from poll_participants where poll_id = ? and user_id = ?").bind(id, respondent.id).run();
    await expect(pollDetail(db, admin, circle, id)).resolves.toMatchObject(counted);
    await memberVote(db, respondent, circle, id, { [first.id]: "yes", [second.id]: "no" });
    expect(await participant()).toBe(respondent.id);
    await updateMember(db, admin, circle, respondent.id, "suspended", "member");
    await expect(pollDetail(db, admin, circle, id)).resolves.toMatchObject({
      member_total: initial.member_total, member_answered: 0, guest_count: 1,
      slots: [{ id: first.id, yes: 1, unanswered: initial.member_total }, { id: second.id, no: 0, unanswered: initial.member_total }],
    });
  });

  it("rolls back a guest ballot that contains a candidate from another poll", async () => {
    const id = await savePoll(db, admin, circle, null, null, pollInput(), proposedDates());
    const other = await savePoll(db, admin, circle, null, null, pollInput(), proposedDates());
    const share = hash("8");
    const edit = hash("a");
    await managePoll(db, admin, circle, id, "share", share);
    const [own] = (await guestPoll(db, share, null))!.slots;
    const [foreignSlot] = (await pollDetail(db, admin, circle, other))!.slots;
    const invalid = { [own.id]: "maybe", [foreignSlot.id]: "yes" } as const;
    await expect(guestVote(db, share, edit, "新規", invalid)).rejects.toMatchObject({ reason: "invalid_votes", status: 400 });
    await expect(guestPoll(db, share, edit)).resolves.toMatchObject({ name: null, votes: {} });
    await guestVote(db, share, edit, "元の名前", { [own.id]: "no" });
    await expect(guestVote(db, share, edit, "変更後の名前", invalid)).rejects.toMatchObject({ reason: "invalid_votes", status: 400 });
    await expect(guestPoll(db, share, edit)).resolves.toMatchObject({ name: "元の名前", votes: { [own.id]: "no" } });
    await expect(pollDetail(db, admin, circle, other)).resolves.toMatchObject({ guest_count: 0 });
  });

  it("lets creators edit their events and prevents ordinary members from editing other events", async () => {
    const creator = await newActiveMember();
    const peer = await newActiveMember();
    const input = { ...exhibition, title: "主催者の展示", starts_on: "2026-12-01", ends_before: "2026-12-02", deadline: null };
    const event = await saveEvent(db, creator, circle, null, input);
    await expect(saveEvent(db, peer, circle, event, { ...input, title: "許可されない変更" })).rejects.toMatchObject({ status: 403 });
    await expect(listEvents(db, peer, circle, event)).resolves.toMatchObject([{ title: input.title, can_manage: false }]);
    await expect(saveEvent(db, creator, circle, event, { ...input, title: "主催者が更新" })).resolves.toBe(event);
  });

  it("lets admins suspend members and refuses an admin's attempt to grant admin privileges", async () => {
    const manager = await newActiveMember();
    const peer = await newActiveMember();
    await updateMember(db, admin, circle, manager.id, "active", "admin");
    await expect(updateMember(db, manager, circle, peer.id, "active", "admin")).rejects.toMatchObject({ status: 403 });
    await expect(activeMembership(db, peer, circle)).resolves.toMatchObject({ role: "member" });
    await updateMember(db, manager, circle, peer.id, "suspended", "member");
    await expect(activeMembership(db, peer, circle)).resolves.toBeNull();
  });

  it("restricts activity management to authorized members and attendance to the same circle", async () => {
    const peer = await newActiveMember();
    const poll = await savePoll(db, admin, circle, null, null, pollInput(), proposedDates());
    const [slot] = (await pollDetail(db, admin, circle, poll))!.slots;
    const activity = (await managePoll(db, admin, circle, poll, "finalize", slot.id))!;
    const attend = { kind: "attendance", attendance: "going" } as const;
    const move = { kind: "move", start: later(54), end: later(55) } as const;

    await expect(getActivity(db, outsider, circle, activity)).resolves.toBeNull();
    await expect(updateActivity(db, outsider, circle, activity, attend)).rejects.toMatchObject({ status: 403 });
    await expect(getActivity(db, peer, circle, activity)).resolves.toMatchObject({ can_manage: false, attendance: null });
    await updateActivity(db, peer, circle, activity, attend);
    await expect(updateActivity(db, peer, circle, activity, move)).rejects.toMatchObject({ status: 403 });
    await expect(updateActivity(db, peer, circle, activity, { kind: "cancel" })).rejects.toMatchObject({ status: 403 });
    await expect(getActivity(db, peer, circle, activity)).resolves.toMatchObject({ attendance: "going", starts_at: slot.starts_at, cancelled_at: null });
    await updateActivity(db, admin, circle, activity, move);
    await expect(getActivity(db, admin, circle, activity)).resolves.toMatchObject({ can_manage: true, starts_at: move.start });
  });

  it("signs in the local dev owner atomically, reuses the profile on re-login, and preserves suspended state", async () => {
    const devOrigin = "http://127.0.0.1:5173";
    const devCircleId = "00000000-0000-4000-8000-00000000d001";
    const env = { APP_ENV: "development", ALLOWED_GOOGLE_HOSTED_DOMAINS: "shibalab.test", DB: db } as unknown as Env;
    const stateFor = (cookie?: string) => createRequestState(
      new Request(`${devOrigin}/login`, { method: "POST", headers: cookie ? { Cookie: cookie } : undefined }),
      env, devOrigin, "dev-login-integration",
    );

    const first = stateFor();
    await startDevSession(first);
    const firstCookie = first.headers.getSetCookie()[0].split(";", 1)[0];
    expect(firstCookie).toMatch(/^shibalab-session=[\w-]{43}$/);
    const user1 = await sessionUser(stateFor(firstCookie));
    expect(user1).toMatchObject({ name: "ローカル開発者" });
    await expect(activeMembership(db, user1!, devCircleId)).resolves.toMatchObject({ role: "owner", status: "active" });

    // Re-login rotates the session and reuses the same profile/membership without creating duplicates.
    const second = stateFor(firstCookie);
    await startDevSession(second);
    const secondCookie = second.headers.getSetCookie()[0].split(";", 1)[0];
    expect(secondCookie).not.toBe(firstCookie);
    await expect(sessionUser(stateFor(firstCookie))).resolves.toBeNull();
    const user2 = await sessionUser(stateFor(secondCookie));
    expect(user2?.id).toBe(user1!.id);
    expect(await db.prepare("select count(*) n from profiles where google_sub = 'local-dev'").first("n")).toBe(1);
    expect(await db.prepare("select count(*) n from memberships where circle_id = ?").bind(devCircleId).first("n")).toBe(1);

    // Suspending the dev membership locally is preserved on subsequent dev logins.
    await db.prepare("update memberships set status = 'suspended' where circle_id = ? and user_id = ?").bind(devCircleId, user2!.id).run();
    const third = stateFor(secondCookie);
    await startDevSession(third);
    const thirdCookie = third.headers.getSetCookie()[0].split(";", 1)[0];
    const user3 = await sessionUser(stateFor(thirdCookie));
    await expect(activeMembership(db, user3!, devCircleId)).resolves.toBeNull();
  });
});
