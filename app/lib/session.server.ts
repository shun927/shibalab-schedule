import { configuredDomains } from "./runtime-config.server";
import { dayMs, dbNow, runQuery } from "./db.server";
import { randomToken, tokenHash, validToken } from "./request.server";
import type { RequestState } from "./request.server";

const sessionCookie = (state: RequestState) => state.secure ? "__Host-shibalab-session" : "shibalab-session";
const lifetime = 7 * dayMs;

export async function sessionUser(state: RequestState) {
  const token = state.cookies.get(sessionCookie(state));
  if (!validToken(token)) return null;
  const sessionHash = await tokenHash(token);
  const user = await runQuery(state.env.DB.prepare(`select p.id, p.display_name, s.hosted_domain
    from sessions s join profiles p on p.id = s.user_id
    where s.token_hash = ? and s.expires_at > ${dbNow}`).bind(sessionHash)
    .first<{ id: string; display_name: string; hosted_domain: string }>());
  if (!user || !configuredDomains(state.env.ALLOWED_GOOGLE_HOSTED_DOMAINS).includes(user.hosted_domain)) return null;
  return { id: user.id, name: user.display_name, sessionHash };
}

export async function startSession(state: RequestState, identity: { sub: string; domain: string; name: string }) {
  const db = state.env.DB;
  const current = state.cookies.get(sessionCookie(state));
  const token = randomToken();
  const [nextHash, currentHash] = await Promise.all([tokenHash(token), validToken(current) ? tokenHash(current) : null]);
  await runQuery(db.batch([
    db.prepare(`insert into profiles (id, google_sub, display_name) values (?, ?, ?)
      on conflict(google_sub) do update set display_name = excluded.display_name`)
      .bind(crypto.randomUUID(), identity.sub, identity.name),
    db.prepare("delete from sessions where token_hash = ?").bind(currentHash),
    db.prepare(`insert into sessions (token_hash, user_id, hosted_domain, expires_at)
      select ?, p.id, ?, ${dbNow} + ? from profiles p where p.google_sub = ?`)
      .bind(nextHash, identity.domain, lifetime, identity.sub),
  ]));
  state.writeCookie(sessionCookie(state), token, "/", lifetime / 1000);
}

const devSub = "local-dev";
const devCircle = "00000000-0000-4000-8000-00000000d001";

/**
 * Development-only sign-in that skips Google: signs in a fixed local profile as owner of a local circle.
 * `APP_ENV=development` only accepts loopback origins (see resolveRuntimeConfig), so this never runs on staging or production.
 */
export async function startDevSession(state: RequestState) {
  const domain = configuredDomains(state.env.ALLOWED_GOOGLE_HOSTED_DOMAINS)[0];
  if (state.env.APP_ENV !== "development" || !domain) throw new Response(null, { status: 404 });
  await startSession(state, { sub: devSub, domain, name: "ローカル開発者" });
  const db = state.env.DB;
  await runQuery(db.batch([
    db.prepare("insert into circles (id, name) values (?, 'ShibaLab（ローカル）') on conflict (id) do nothing").bind(devCircle),
    db.prepare(`insert into memberships (circle_id, user_id, display_name, role, status)
      select ?, p.id, 'ローカル開発者', 'owner', 'active' from profiles p where p.google_sub = ?
      on conflict (circle_id, user_id) do nothing`).bind(devCircle, devSub),
  ]));
}

export async function endSession(state: RequestState) {
  const token = state.cookies.get(sessionCookie(state));
  if (validToken(token)) {
    await runQuery(state.env.DB.prepare("delete from sessions where token_hash = ?").bind(await tokenHash(token)).run());
  }
  state.writeCookie(sessionCookie(state), "", "/", 0);
}
