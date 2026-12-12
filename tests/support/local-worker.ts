import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { anotherCircle, foreign, seedDatabase } from "./database.ts";
import { fixtureDomain, fixtureGoogleClient, origin } from "./fixture-config.ts";

const config = {
  APP_ENV: "development", APP_ORIGIN: origin,
  ALLOWED_GOOGLE_HOSTED_DOMAINS: fixtureDomain, GOOGLE_CLIENT_ID: fixtureGoogleClient,
  GOOGLE_CALENDAR_CLIENT_ID: fixtureGoogleClient, GOOGLE_CALENDAR_CLIENT_SECRET: "calendar-fixture",
  CALENDAR_TOKEN_KEY: Buffer.alloc(32, 1).toString("base64"),
  GOOGLE_CLIENT_SECRET: "fixture-google-secret",
  TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
};
const folder = resolve("build/local/server");
const build = JSON.parse(await readFile(resolve(folder, "wrangler.json"), "utf8")) as {
  main: string; compatibility_date: string; compatibility_flags: string[]; assets: { directory: string };
  ratelimits: { name: string; namespace_id: string; simple: { limit: number; period: 10 | 60 } }[];
};
const chunks = (await readdir(folder, { recursive: true })).filter(file => file.endsWith(".js") && file !== build.main);
const modules = [build.main, ...chunks].map(file => ({ type: "ESModule" as const, path: resolve(folder, file) }));
const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
const keyId = "fixture-google-key";
const jwk = { ...await exportJWK(publicKey), kid: keyId, alg: "RS256", use: "sig" };

const worker = new Miniflare(convertV4MiniflareOptions({
  name: "shibalab-e2e", host: "127.0.0.1", port: Number(new URL(origin).port),
  modules, modulesRoot: folder,
  compatibilityDate: build.compatibility_date, compatibilityFlags: build.compatibility_flags,
  assets: { directory: resolve(folder, build.assets.directory), routerConfig: { has_user_worker: true } },
  ratelimits: Object.fromEntries(build.ratelimits.map(({ name, ...settings }) => [name, settings])),
  d1Databases: { DB: "shibalab-e2e" },
  bindings: config,
  outboundService: async request => {
    const url = new URL(request.url);
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
    if (url.href === "https://oauth2.googleapis.com/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const code = JSON.parse(Buffer.from(form.get("code") ?? "", "base64url").toString("utf8")) as {
        sub: string; nonce: string; domain: string; challenge: string;
      };
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (challenge !== code.challenge || form.get("redirect_uri") !== `${origin}/auth/google/callback`) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const token = await new SignJWT({ nonce: code.nonce, hd: code.domain, email_verified: true, name: "学生" })
        .setProtectedHeader({ alg: "RS256", kid: keyId }).setIssuer("https://accounts.google.com")
        .setAudience(fixtureGoogleClient).setSubject(code.sub).setExpirationTime("5m").sign(privateKey);
      return Response.json({ id_token: token });
    }
    if (url.href === "https://challenges.cloudflare.com/turnstile/v0/siteverify" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const success = form.get("secret") === config.TURNSTILE_SECRET_KEY && form.get("response") === "XXXX.DUMMY.TOKEN.XXXX";
      return Response.json(success ? { success, hostname: "example.com" } : { success, "error-codes": ["invalid-input-response"] });
    }
    return new Response(null, { status: 502 });
  },
}));

await worker.ready;
const db = await worker.getD1Database("DB");
await seedDatabase(db);
await db.prepare(`insert into calendar_connections
  (id, user_id, google_sub, account_label, scopes, token_ct, sync_calendar_id, sync_mode, last_synced_at)
  values ('test', ?, 'fixture', 'test@example.com', ?, 'fixture', 'test-cal', 'not_declined', ?)`)
  .bind(foreign, JSON.stringify(["https://www.googleapis.com/auth/calendar.freebusy",
    "https://www.googleapis.com/auth/calendar.app.created"]), Date.now()).run();

// A crowded day in the second circle for testing month layout independently of the invite flow.
const poll = crypto.randomUUID();
const slot = crypto.randomUUID();
const start = Date.parse("2027-04-12T12:00:00+09:00");
const end = start + 6 * 3600000;
await db.batch([
  db.prepare("insert into polls (id,circle_id,created_by,title,deadline,state) values (?,?,?,?,?,'finalized')")
    .bind(poll, anotherCircle, foreign, "展示見学", start - 86400000),
  db.prepare("insert into poll_slots (id,poll_id,starts_at,ends_at) values (?,?,?,?)").bind(slot, poll, start, end),
  db.prepare("insert into activities (id,circle_id,poll_id,slot_id,title,starts_at,ends_at) values (?,?,?,?,?,?,?)")
    .bind(crypto.randomUUID(), anotherCircle, poll, slot, "展示見学と設営ミーティング", start, end),
  ...["春の制作展", "公開講評会", "映像上映会"].map((title, index) =>
    db.prepare(`insert into events (id,circle_id,created_by,title,kind,starts_on,ends_before,deadline)
      values (?,?,?,?,'exhibition','2027-04-12','2027-04-15',?)`)
      .bind(crypto.randomUUID(), anotherCircle, foreign, title, end + index * 3600000)),
]);
process.on("SIGTERM", () => { void worker.dispose(); });
process.on("SIGINT", () => { void worker.dispose(); });
