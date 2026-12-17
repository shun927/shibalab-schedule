import { z } from "zod";
import { adminRole, asMember, changed, DatabaseError, dayMs, dbNow, guardedBatch, isoTime, runQuery } from "./db.server";
import type { Actor } from "./db.server";
import { readBodyBytes, tokenHash } from "./request.server";
import { formatSlot } from "./schedule";

const publicKeyPattern = /^[0-9a-f]{64}$/i;

function publicKey(env: Pick<Env, "DISCORD_PUBLIC_KEY">) {
  const key = env.DISCORD_PUBLIC_KEY?.trim();
  return key && publicKeyPattern.test(key) ? key : null;
}

export function discordConfigured(env: Pick<Env, "DISCORD_PUBLIC_KEY">) {
  return publicKey(env) !== null;
}

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
const signatureTolerance = 5 * 60_000;

/** Verifies Discord's Ed25519 signature over `timestamp + raw body` and rejects timestamps outside a 5 minute window. */
export async function verifyDiscordSignature(key: string, signature: string | null, timestamp: string | null,
  body: Uint8Array, now = Date.now()) {
  if (!signature || !timestamp || !/^[0-9a-f]{128}$/i.test(signature) || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now - Number(timestamp) * 1000) > signatureTolerance) return false;
  const verifier = await crypto.subtle.importKey("raw", hexBytes(key), { name: "Ed25519" }, false, ["verify"]);
  const message = new Uint8Array(timestamp.length + body.byteLength);
  message.set(new TextEncoder().encode(timestamp));
  message.set(body, timestamp.length);
  return crypto.subtle.verify({ name: "Ed25519" }, verifier, hexBytes(signature), message);
}

// Crockford-like alphabet without 0/O/1/I; 32 symbols so `byte % 32` stays uniform.
const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const codeLength = 10;
export const linkCodeMinutes = 15;

export function normalizeLinkCode(value: string) {
  const code = value.normalize("NFKC").toUpperCase().replace(/[\s-]/g, "");
  return code.length === codeLength && [...code].every(symbol => codeAlphabet.includes(symbol)) ? code : null;
}

/** Issues a one-time code an admin enters with `/link` in the Discord channel to connect. Returns it once, formatted. */
export async function createDiscordLinkCode(db: D1Database, actor: Actor, circle: string) {
  const code = Array.from(crypto.getRandomValues(new Uint8Array(codeLength)), byte => codeAlphabet[byte % 32]).join("");
  const hash = await tokenHash(code);
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle,
    `insert into write_guards select ?, actor.circle_id from actor where ${adminRole}`, guard), guard => [
    db.prepare(`insert into discord_link_codes (code_hash, circle_id, created_by, expires_at)
      select ?, target_id, ?, ${dbNow} + ? from write_guards where id = ?`).bind(hash, actor.id, linkCodeMinutes * 60_000, guard),
    db.prepare(`insert into audit_logs (circle_id, actor_id, operation)
      select target_id, ?, 'discord_link_code_created' from write_guards where id = ?`).bind(actor.id, guard),
  ]);
  changed(result);
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

type ChannelRow = { channel_id: string; guild_id: string; channel_name: string; linked_at: number };

export async function listDiscordChannels(db: D1Database, actor: Actor, circle: string) {
  const { results } = await runQuery(asMember(db, actor, circle, `select d.channel_id, d.guild_id, d.channel_name, d.linked_at
    from actor join discord_channels d on d.circle_id = actor.circle_id where ${adminRole} order by d.linked_at`).all<ChannelRow>());
  return results.map(row => ({ ...row, linked_at: isoTime(row.linked_at) }));
}

export async function unlinkDiscordChannel(db: D1Database, actor: Actor, circle: string, channel: string) {
  const [result] = await guardedBatch(db, guard => asMember(db, actor, circle,
    `insert into write_guards select ?, d.channel_id from actor join discord_channels d on d.circle_id = actor.circle_id
      where ${adminRole} and d.channel_id = ?`, guard, channel), guard => [
    db.prepare("delete from discord_channels where channel_id = (select target_id from write_guards where id = ?)").bind(guard),
    db.prepare(`insert into audit_logs (circle_id, actor_id, operation, target_id)
      select ?, ?, 'discord_channel_unlinked', target_id from write_guards where id = ?`).bind(circle, actor.id, guard),
  ]);
  changed(result);
}

type Place = { guildId: string; channelId: string; channelName: string };

/**
 * Consumes a link code for a channel. The code's issuer must still be an active owner/admin,
 * and a channel already linked to any circle stays linked (the code is then left unused).
 */
export async function linkDiscordChannel(db: D1Database, code: string, place: Place) {
  const hash = await tokenHash(code);
  const results = await guardedBatch(db, guard => db.prepare(`insert into write_guards
    select ?, l.circle_id from discord_link_codes l
      join memberships m on m.circle_id = l.circle_id and m.user_id = l.created_by
    where l.code_hash = ? and l.expires_at > ${dbNow} and m.status = 'active' and m.role in ('owner', 'admin')
      and not exists (select 1 from discord_channels d where d.channel_id = ?)`).bind(guard, hash, place.channelId), guard => [
    db.prepare(`insert into discord_channels (channel_id, guild_id, circle_id, channel_name)
      select ?, ?, target_id, ? from write_guards where id = ?`).bind(place.channelId, place.guildId, place.channelName.slice(0, 100), guard),
    db.prepare(`insert into audit_logs (circle_id, actor_id, operation, target_id)
      select l.circle_id, l.created_by, 'discord_channel_linked', ? from discord_link_codes l
      where l.code_hash = ? and exists (select 1 from write_guards where id = ?)`).bind(place.channelId, hash, guard),
    db.prepare("delete from discord_link_codes where code_hash = ? and exists (select 1 from write_guards where id = ?)").bind(hash, guard),
    db.prepare("select c.name from discord_channels d join circles c on c.id = d.circle_id where d.channel_id = ?").bind(place.channelId),
  ]);
  const circle = (results[4].results as { name: string }[])[0];
  if (results[0].meta.changes) return { status: "linked", circleName: circle.name } as const;
  return { status: circle ? "already_linked" : "invalid" } as const;
}

export const scheduleDays = 30;
const scheduleLimit = 10;

type ScheduleRow = { title: string; starts_at: number; ends_at: number };

export type ChannelSchedule = {
  circle: { id: string; name: string };
  /** True when more activities exist than `activities` holds. */
  more: boolean;
  activities: { title: string; starts_at: string; ends_at: string }[];
};

/** Confirmed, not cancelled activities overlapping the next 30 days for the circle linked to this channel; null when unlinked. */
export async function channelSchedule(db: D1Database, guildId: string, channelId: string): Promise<ChannelSchedule | null> {
  const [linked, activities] = await runQuery(db.batch([
    db.prepare(`select c.id, c.name from discord_channels d join circles c on c.id = d.circle_id
      where d.channel_id = ? and d.guild_id = ?`).bind(channelId, guildId),
    db.prepare(`select a.title, a.starts_at, a.ends_at from discord_channels d join activities a on a.circle_id = d.circle_id
      where d.channel_id = ? and d.guild_id = ? and a.cancelled_at is null and a.ends_at > ${dbNow} and a.starts_at < ${dbNow} + ?
      order by a.starts_at limit ?`).bind(channelId, guildId, scheduleDays * dayMs, scheduleLimit + 1),
  ]));
  const circle = (linked.results as { id: string; name: string }[])[0];
  if (!circle) return null;
  const rows = activities.results as ScheduleRow[];
  return {
    circle,
    more: rows.length > scheduleLimit,
    activities: rows.slice(0, scheduleLimit).map(row => ({ title: row.title, starts_at: isoTime(row.starts_at), ends_at: isoTime(row.ends_at) })),
  };
}

const snowflake = z.string().regex(/^\d{17,20}$/);
const interactionSchema = z.object({
  id: snowflake,
  type: z.number().int(),
  guild_id: snowflake.optional(),
  channel_id: snowflake.optional(),
  channel: z.object({ name: z.string().optional() }).optional(),
  member: z.object({ permissions: z.string().regex(/^\d+$/) }).optional(),
  data: z.object({
    name: z.string(),
    options: z.array(z.object({ name: z.string(), value: z.unknown() })).optional(),
  }).optional(),
});
type Interaction = z.infer<typeof interactionSchema>;

const ping = 1;
const applicationCommand = 2;
const ephemeral = 1 << 6;
const manageGuild = (1n << 3n) | (1n << 5n); // ADMINISTRATOR | MANAGE_GUILD
const maxInteractionBytes = 65_536;
export const maxMessageLength = 2_000;

/** Discord markdown treats a backslash before any punctuation as a literal character. */
const plain = (value: string) => value.replace(/\s+/g, " ").replace(/[\\*_~`|>#[\]()<@:]/g, "\\$&");

function reply(content: string) {
  return Response.json({ type: 4, data: { content, flags: ephemeral, allowed_mentions: { parse: [] } } });
}

const notLinked = "このチャンネルはサークルと連携されていません。管理者が Web の「メンバー」画面で連携コードを発行し、/連携（/link）で連携してください。";

const moreActivities = "ほかにも予定があります。";

/**
 * Renders `/schedule` within Discord's message limit. Activities are added in order while they fit; when one is dropped
 * (or the query had more), the notice and the Web link are always kept.
 */
export function formatScheduleMessage(schedule: ChannelSchedule, origin: string) {
  const header = `**${plain(schedule.circle.name)}** の今後${scheduleDays}日の確定予定`;
  const link = `<${origin}/c/${schedule.circle.id}>`;
  if (!schedule.activities.length) return [header, "予定はありません。", link].join("\n");
  const lines = schedule.activities.map(activity => `- ${formatSlot(activity)}　${plain(activity.title)}`);
  const full = [header, ...lines, link].join("\n");
  if (!schedule.more && full.length <= maxMessageLength) return full;
  const shown: string[] = [];
  let length = header.length + 1 + moreActivities.length + 1 + link.length;
  for (const line of lines) {
    if (length + line.length + 1 > maxMessageLength) break;
    shown.push(line);
    length += line.length + 1;
  }
  return [header, ...shown, moreActivities, link].join("\n");
}

async function scheduleMessage(db: D1Database, guildId: string, channelId: string, origin: string) {
  const schedule = await channelSchedule(db, guildId, channelId);
  return schedule ? formatScheduleMessage(schedule, origin) : notLinked;
}

async function linkMessage(db: D1Database, interaction: Interaction, guildId: string, channelId: string) {
  if (!interaction.member || !(BigInt(interaction.member.permissions) & manageGuild)) {
    return "チャンネルの連携には「サーバー管理」権限が必要です。";
  }
  const supplied = interaction.data?.options?.find(option => option.name === "code")?.value;
  const code = typeof supplied === "string" ? normalizeLinkCode(supplied) : null;
  if (!code) return "連携コードが正しくありません。Web の「メンバー」画面で発行したコードを入力してください。";
  const result = await linkDiscordChannel(db, code, { guildId, channelId, channelName: interaction.channel?.name ?? "" });
  if (result.status === "linked") {
    return `このチャンネルを「${plain(result.circleName)}」と連携しました。/予定（/schedule）で今後の確定予定を表示できます。`;
  }
  if (result.status === "already_linked") return "このチャンネルは既にサークルと連携されています。連携先を変えるには Web の「メンバー」画面で解除してください。";
  return "連携コードが無効か期限切れです。Web の「メンバー」画面で新しいコードを発行してください。";
}

/** Handles `POST /api/v1/webhooks/discord` (HTTP interactions). Every reply is ephemeral and never mentions anyone. */
export async function handleDiscordInteraction(env: Pick<Env, "DB" | "DISCORD_PUBLIC_KEY">, request: Request, origin: string) {
  const key = publicKey(env);
  if (!key) return new Response(null, { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const body = await readBodyBytes(request, maxInteractionBytes);
  if (!body) return new Response(null, { status: 413 });
  const signature = request.headers.get("X-Signature-Ed25519");
  if (!await verifyDiscordSignature(key, signature, request.headers.get("X-Signature-Timestamp"), body)) {
    return new Response("invalid request signature", { status: 401 });
  }
  let interaction: Interaction;
  try {
    interaction = interactionSchema.parse(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (interaction.type === ping) return Response.json({ type: ping });
  try {
    const first = await runQuery(env.DB.prepare("insert into discord_interactions (id) values (?) on conflict do nothing")
      .bind(interaction.id).run());
    if (!first.meta.changes) return reply("この操作は処理済みです。");
    if (interaction.type !== applicationCommand || !interaction.data) return reply("この操作には対応していません。");
    const { guild_id: guildId, channel_id: channelId } = interaction;
    if (!guildId || !channelId) return reply("サーバーのチャンネルで実行してください。");
    if (interaction.data.name === "schedule") return reply(await scheduleMessage(env.DB, guildId, channelId, origin));
    if (interaction.data.name === "link") return reply(await linkMessage(env.DB, interaction, guildId, channelId));
    return reply("この操作には対応していません。");
  } catch (error) {
    if (error instanceof DatabaseError) return reply("現在処理できません。しばらくしてからお試しください。");
    throw error;
  }
}
