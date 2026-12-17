import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ChannelSchedule, createDiscordLinkCode, formatScheduleMessage, handleDiscordInteraction, listDiscordChannels, maxMessageLength,
  unlinkDiscordChannel,
} from "../../app/lib/discord.server";
import { DatabaseError } from "../../app/lib/db.server";
import { pollDetail } from "../../app/lib/poll-read.server";
import { managePoll, savePoll } from "../../app/lib/poll-write.server";
import { expireP1Records } from "../../app/lib/retention.server";
import { anotherCircle, circle, fixtureActor, foreign, owner, student, testDatabase } from "../support/database";

const origin = "https://shibalab.example";
const guild = "100000000000000001";
const channel = "200000000000000001";
const otherChannel = "200000000000000002";
const manageGuild = String(1 << 5);
const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");

let db: D1Database;
let close: () => Promise<void>;
let nextId = 300000000000000000n;

beforeEach(async () => {
  ({ db, close } = await testDatabase());
});

afterEach(async () => {
  await close();
});

async function signed(body: unknown, { timestamp = Math.floor(Date.now() / 1000), tamper = false } = {}) {
  const raw = JSON.stringify(body);
  const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(`${timestamp}${raw}`));
  return new Request(`${origin}/api/v1/webhooks/discord`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature-Ed25519": Buffer.from(signature).toString("hex"), "X-Signature-Timestamp": String(timestamp) },
    body: tamper ? raw.replace("}", ",\"x\":1}") : raw,
  });
}

const deliver = (request: Request, key: string | undefined = publicKey) =>
  handleDiscordInteraction({ DB: db, DISCORD_PUBLIC_KEY: key }, request, origin);

function command(name: string, options: { id?: string; channelId?: string; permissions?: string; code?: string } = {}) {
  return {
    id: options.id ?? String(nextId++), type: 2, guild_id: guild, channel_id: options.channelId ?? channel,
    channel: { id: options.channelId ?? channel, name: "予定" },
    member: { user: { id: "400000000000000001" }, permissions: options.permissions ?? "0" },
    data: { name, ...(options.code === undefined ? {} : { options: [{ name: "code", type: 3, value: options.code }] }) },
  };
}

async function content(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json() as { type: number; data: { content: string; flags: number; allowed_mentions: unknown } };
  expect(body).toMatchObject({ type: 4, data: { flags: 64, allowed_mentions: { parse: [] } } });
  return body.data.content;
}

describe("Discord interactions endpoint", () => {
  it("verifies signatures and timestamps before answering PING", async () => {
    const ping = { id: String(nextId++), type: 1 };
    expect((await deliver(await signed(ping), "")).status).toBe(404);
    expect((await deliver(await signed(ping, { tamper: true }))).status).toBe(401);
    expect((await deliver(await signed(ping, { timestamp: Math.floor(Date.now() / 1000) - 600 }))).status).toBe(401);
    const unsigned = await signed(ping);
    unsigned.headers.delete("X-Signature-Ed25519");
    expect((await deliver(unsigned)).status).toBe(401);
    const pong = await deliver(await signed(ping));
    expect(pong.status).toBe(200);
    expect(await pong.json()).toEqual({ type: 1 });
    const put = await deliver(new Request(await signed(ping), { method: "PUT" }));
    expect(put.status).toBe(405);
    expect(put.headers.get("Allow")).toBe("POST");
  });

  it("links a channel with a one-time admin code and requires Manage Server", async () => {
    await expect(createDiscordLinkCode(db, fixtureActor(student), circle)).rejects.toBeInstanceOf(DatabaseError);
    const code = await createDiscordLinkCode(db, fixtureActor(owner), circle);
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);

    expect(await content(await deliver(await signed(command("link", { code }))))).toContain("「サーバー管理」権限");
    expect(await content(await deliver(await signed(command("link", { code: "WRONG", permissions: manageGuild }))))).toContain("正しくありません");

    const linking = command("link", { code: ` ${code.toLowerCase()} `, permissions: manageGuild });
    expect(await content(await deliver(await signed(linking)))).toContain("「ShibaLab」と連携しました");
    expect(await content(await deliver(await signed(linking)))).toBe("この操作は処理済みです。");
    expect(await content(await deliver(await signed(command("link", { code, channelId: otherChannel, permissions: manageGuild })))))
      .toContain("無効か期限切れ");

    const foreignCode = await createDiscordLinkCode(db, fixtureActor(foreign), anotherCircle);
    expect(await content(await deliver(await signed(command("link", { code: foreignCode, permissions: manageGuild })))))
      .toContain("既にサークルと連携");
    expect(await listDiscordChannels(db, fixtureActor(owner), circle)).toMatchObject([{ channel_id: channel, guild_id: guild, channel_name: "予定" }]);
    expect(await listDiscordChannels(db, fixtureActor(foreign), anotherCircle)).toEqual([]);
  });

  it("rejects expired codes and codes whose issuer is no longer an admin", async () => {
    const expired = await createDiscordLinkCode(db, fixtureActor(owner), circle);
    await db.prepare("update discord_link_codes set expires_at = 0").run();
    expect(await content(await deliver(await signed(command("link", { code: expired, permissions: manageGuild })))))
      .toContain("無効か期限切れ");

    const suspended = await createDiscordLinkCode(db, fixtureActor(owner), circle);
    await db.prepare("update memberships set status = 'suspended' where user_id = ?").bind(owner).run();
    expect(await content(await deliver(await signed(command("link", { code: suspended, permissions: manageGuild })))))
      .toContain("無効か期限切れ");

    expect(await expireP1Records(db)).toMatchObject({ discordLinkCodes: 1 });
  });

  it("shows only the linked circle's upcoming confirmed activities", async () => {
    expect(await content(await deliver(await signed(command("schedule"))))).toContain("連携されていません");

    const start = Date.now() + 2 * 86_400_000;
    const pollId = await savePoll(db, fixtureActor(owner), circle, null, null, {
      title: "冬の展示 *訪問*", description: "", deadline: new Date(Date.now() + 86_400_000).toISOString(), event_id: null, initial_state: "open",
    }, [{ starts_at: new Date(start).toISOString(), ends_at: new Date(start + 7_200_000).toISOString() }]);
    const detail = await pollDetail(db, fixtureActor(owner), circle, pollId);
    await managePoll(db, fixtureActor(owner), circle, pollId, "finalize", detail!.slots[0].id);
    const otherPoll = await savePoll(db, fixtureActor(foreign), anotherCircle, null, null, {
      title: "別サークルの予定", description: "", deadline: new Date(Date.now() + 86_400_000).toISOString(), event_id: null, initial_state: "open",
    }, [{ starts_at: new Date(start).toISOString(), ends_at: new Date(start + 7_200_000).toISOString() }]);
    const otherDetail = await pollDetail(db, fixtureActor(foreign), anotherCircle, otherPoll);
    await managePoll(db, fixtureActor(foreign), anotherCircle, otherPoll, "finalize", otherDetail!.slots[0].id);

    const code = await createDiscordLinkCode(db, fixtureActor(owner), circle);
    await content(await deliver(await signed(command("link", { code, permissions: manageGuild }))));
    const message = await content(await deliver(await signed(command("schedule"))));
    expect(message).toContain("冬の展示 \\*訪問\\*");
    expect(message).toContain(`<${origin}/c/${circle}>`);
    expect(message).not.toContain("別サークルの予定");
    expect(await content(await deliver(await signed({ ...command("schedule"), guild_id: "100000000000000002" })))).toContain("連携されていません");

    await expect(unlinkDiscordChannel(db, fixtureActor(foreign), anotherCircle, channel)).rejects.toBeInstanceOf(DatabaseError);
    await unlinkDiscordChannel(db, fixtureActor(owner), circle, channel);
    expect(await content(await deliver(await signed(command("schedule"))))).toContain("連携されていません");
  });
});

describe("/schedule message length", () => {
  const more = "ほかにも予定があります。";
  const link = `<${origin}/c/${circle}>`;
  const schedule = (titles: string[], hasMore = false): ChannelSchedule => ({
    circle: { id: circle, name: "ShibaLab" },
    more: hasMore,
    activities: titles.map((title, index) => ({
      title, starts_at: `2026-12-${String(20 + index).padStart(2, "0")}T01:00:00Z`, ends_at: `2026-12-${String(20 + index).padStart(2, "0")}T03:00:00Z`,
    })),
  });
  /** Titles (at most 120 characters each) whose escaped lines add exactly `extra` characters to an all-empty-title message. */
  const titlesAdding = (extra: number) => Array.from({ length: 10 }, () => {
    const escaped = Math.min(240, extra);
    extra -= escaped;
    return "*".repeat(Math.floor(escaped / 2)) + "a".repeat(escaped % 2);
  });

  it("keeps every activity when the message is exactly at the limit", () => {
    const base = formatScheduleMessage(schedule(Array(10).fill("")), origin).length;
    const message = formatScheduleMessage(schedule(titlesAdding(maxMessageLength - base)), origin);
    expect(message.length).toBe(maxMessageLength);
    expect(message.split("\n").filter(line => line.startsWith("- "))).toHaveLength(10);
    expect(message).not.toContain(more);
    expect(message.endsWith(link)).toBe(true);
  });

  it("drops whole activities but keeps the notice and link one character over the limit", () => {
    const base = formatScheduleMessage(schedule(Array(10).fill("")), origin).length;
    const message = formatScheduleMessage(schedule(titlesAdding(maxMessageLength - base + 1)), origin);
    expect(message.length).toBeLessThanOrEqual(maxMessageLength);
    expect(message.split("\n").filter(line => line.startsWith("- ")).length).toBeLessThan(10);
    expect(message.endsWith(`${more}\n${link}`)).toBe(true);
  });

  it("stays within the limit for ten 120-character titles that are all escaped", () => {
    const message = formatScheduleMessage(schedule(Array(10).fill("*_".repeat(60)), true), origin);
    expect(message.length).toBeLessThanOrEqual(maxMessageLength);
    expect(message.split("\n").filter(line => line.startsWith("- ")).length).toBeGreaterThan(0);
    expect(message.endsWith(`${more}\n${link}`)).toBe(true);
  });
});
