import { createRemoteJWKSet, jwtVerify } from "jose";
import { encodeBase64url, randomToken, sha256 } from "./request.server";
import { startSession } from "./session.server";
import type { RequestState } from "./request.server";
import { configuredDomains } from "./runtime-config.server";

const issuer = "https://accounts.google.com";
const signingKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
function allowedDomains(state: RequestState) {
  return configuredDomains(state.env.ALLOWED_GOOGLE_HOSTED_DOMAINS);
}

function cookie(state: RequestState, key: string) { return `${state.secure ? "__Host-" : ""}${key}`; }

function googleCredentials(state: RequestState) {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = state.env;
  const domains = allowedDomains(state);
  return clientId && clientSecret && domains.length ? { clientId, clientSecret, domains } : null;
}

export function googleConfigured(state: RequestState) { return googleCredentials(state) !== null; }

const invitePath = /^\/invite\/[\w-]{43}$/;
const guestPath = /^\/p\/[\w-]{43}$/;
const circlePath = /^\/c\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?:\/[\w-]+)*\/?$/i;
const nextBase = "https://next.invalid";

/**
 * Accepts only same-origin paths the app can return to after login: an invite link, a guest poll link, or a page inside a circle.
 * The value must already be in the URL parser's normalized form, so dot segments, encoded dots, backslashes,
 * protocol-relative URLs and fragments are all rejected instead of being rewritten.
 */
export function safeNext(value: string | null | undefined) {
  if (!value || value.length > 512 || !value.startsWith("/") || /[^\x21-\x7e]|\\/.test(value)) return "/";
  let url: URL;
  try { url = new URL(value, nextBase); } catch { return "/"; }
  if (url.origin !== nextBase || url.hash || `${url.pathname}${url.search}` !== value) return "/";
  if ((invitePath.test(url.pathname) || guestPath.test(url.pathname)) && !url.search) return value;
  return circlePath.test(url.pathname) ? value : "/";
}

export async function googleStart(state: RequestState, next: string) {
  const credentials = googleCredentials(state);
  if (!credentials) throw new Response("大学 Google の接続設定が必要です。", { status: 503 });
  const flow = { state: randomToken(), nonce: randomToken(), verifier: randomToken(), next, expires: Date.now() + 600_000 };
  state.writeCookie(cookie(state, "google-flow"), JSON.stringify(flow), "/", 600);
  const params = new URLSearchParams({ client_id: credentials.clientId, redirect_uri: `${state.origin}/auth/google/callback`,
    response_type: "code", scope: "openid email profile", state: flow.state,
    nonce: await sha256(flow.nonce).then(buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("")),
    code_challenge: encodeBase64url(await sha256(flow.verifier)), code_challenge_method: "S256", prompt: "select_account" });
  if (credentials.domains.length === 1) params.set("hd", credentials.domains[0]);
  return `${issuer}/o/oauth2/v2/auth?${params}`;
}

export function peekGoogleNext(state: RequestState) {
  const raw = state.cookies.get(cookie(state, "google-flow"));
  if (!raw) return "/";
  try {
    const flow = JSON.parse(raw) as { next?: unknown };
    return typeof flow.next === "string" ? safeNext(flow.next) : "/";
  } catch {
    return "/";
  }
}

export async function completeGoogle(state: RequestState) {
  const params = new URL(state.request.url).searchParams;
  const raw = state.cookies.get(cookie(state, "google-flow"));
  state.writeCookie(cookie(state, "google-flow"), "", "/", 0);
  const credentials = googleCredentials(state);
  const code = params.get("code");
  if (!raw || !code || !credentials) throw new Error("Invalid OAuth callback");
  const flow = JSON.parse(raw) as { state: string; nonce: string; verifier: string; next: string; expires: number };
  if (flow.state !== params.get("state") || !Number.isFinite(flow.expires) || flow.expires < Date.now()) throw new Error("Invalid OAuth state");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code,
      client_id: credentials.clientId, client_secret: credentials.clientSecret,
      redirect_uri: `${state.origin}/auth/google/callback`, code_verifier: flow.verifier }),
    redirect: "manual", signal: AbortSignal.timeout(9_000),
  });
  if (!response.ok) throw new Error("Google OAuth failed");
  const { id_token: idToken } = await response.json() as { id_token?: string };
  if (!idToken) throw new Error("Google ID token is missing");
  const { payload } = await jwtVerify(idToken, signingKeys, { issuer: [issuer, "accounts.google.com"],
    audience: credentials.clientId, requiredClaims: ["exp", "sub", "nonce", "hd", "email_verified"], algorithms: ["RS256"] });
  const domain = typeof payload.hd === "string" ? payload.hd.toLowerCase() : "";
  const nonce = Array.from(new Uint8Array(await sha256(flow.nonce)), byte => byte.toString(16).padStart(2, "0")).join("");
  if (payload.nonce !== nonce || payload.email_verified !== true || !credentials.domains.includes(domain)
    || (payload.azp !== undefined && payload.azp !== credentials.clientId)
    || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== credentials.clientId)) {
    throw new Error("University membership not verified");
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255) throw new Error("Missing Google subject");
  await startSession(state, { sub: payload.sub, domain, name: typeof payload.name === "string" ? payload.name.slice(0, 80) : "" });
  return safeNext(flow.next);
}
