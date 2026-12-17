import { parseCookie, stringifySetCookie } from "cookie";
import { createContext, data } from "react-router";
import { DatabaseError } from "./db.server";

export type Membership = {
  id: string; name: string; display_name: string;
  role: "owner" | "admin" | "member"; status: "active" | "pending" | "suspended";
};

export function createRequestState(
  request: Request,
  env: Env,
  origin: string,
  id: string,
  waitUntilFn?: (promise: Promise<unknown>) => void,
) {
  const headers = new Headers();
  const secure = origin.startsWith("https:");
  const cookies = new Map(Object.entries(parseCookie(request.headers.get("Cookie") ?? "")));

  function writeCookie(name: string, value: string, path: string, maxAge: number) {
    headers.append("Set-Cookie", stringifySetCookie(name, value, { path, maxAge, secure, sameSite: "lax", httpOnly: true }));
  }

  function waitUntil(promise: Promise<unknown>) {
    const safe = promise.catch(() => {});
    if (waitUntilFn) waitUntilFn(safe);
  }

  const submitted: { form?: Promise<URLSearchParams> } = {};
  return { request, env, origin, secure, cookies, writeCookie, waitUntil, headers, nonce: randomToken(18), id, submitted };
}

export const requestContext = createContext<ReturnType<typeof createRequestState>>();
export type RequestState = ReturnType<typeof createRequestState>;

export function formError(error: unknown) {
  if (error instanceof Response) throw error;
  if (error instanceof DatabaseError) {
    if (error.status === 503) {
      return { message: "現在データベースに接続できません。少し待ってからお試しください。", status: 503 };
    }
    const messages: Record<string, string> = {
      feedback_limit: "送信は1時間に5件までです。時間をおいてお試しください。",
      invalid_invite: "この招待リンクは利用できません。",
      poll_closed: "この日程調整の回答受付は終了しました。",
      poll_changed: "候補が更新されました。ページを開き直してください。",
      invalid_votes: "候補が更新されたか、選択内容に誤りがあります。候補を確認してください。",
      invalid_slots: "締切はすべての候補より前に設定してください。候補日時と件数も確認してください。",
      outside_event_window: "会期、休館日、営業時間の範囲内で候補を指定してください。",
      response_unavailable: "この回答は編集できません。主催者にお問い合わせください。",
    };
    return { message: messages[error.reason] ?? (error.status === 403 ? "この操作を行う権限がありません。" : "保存できませんでした。入力内容を確認してください。"),
      status: error.status };
  }
  return { message: error instanceof Error ? "入力内容を確認してください。" : "操作を完了できませんでした。", status: 400 };
}

export function randomToken(bytes = 32) {
  return encodeBase64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function encodeBase64url(value: ArrayBuffer | Uint8Array) {
  return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function sha256(value: string) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

export async function tokenHash(value: string) {
  return Array.from(new Uint8Array(await sha256(value)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function validToken(value?: string): value is string {
  return !!value && /^[a-zA-Z0-9_-]{43}$/.test(value);
}

const csrfMessage = new TextEncoder().encode("shibalab-form-csrf-v1");
const csrfName = (state: RequestState) => state.secure ? "__Host-form-csrf" : "form-csrf";

async function csrfKey(value: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(value), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function csrfForDocument(state: RequestState) {
  const name = csrfName(state);
  let secret = state.cookies.get(name);
  if (!validToken(secret)) secret = randomToken();
  state.writeCookie(name, secret, "/", 7 * 86_400);
  return encodeBase64url(await crypto.subtle.sign("HMAC", await csrfKey(secret), csrfMessage));
}

async function validCsrf(state: RequestState, submitted: string | null) {
  const secret = state.cookies.get(csrfName(state));
  if (!validToken(secret) || !validToken(submitted ?? undefined)) return false;
  const bytes = Uint8Array.from(atob(submitted!.replace(/-/g, "+").replace(/_/g, "/")), character => character.charCodeAt(0));
  return crypto.subtle.verify("HMAC", await csrfKey(secret), bytes, csrfMessage);
}

export function readForm(state: RequestState) {
  return state.submitted.form ??= parseForm(state);
}

const maxFormBytes = 24_576;

function formRejection(state: RequestState, status: number, code: string, message: string) {
  return new Response(`${message}\nエラーコード ${code}\nリクエストID ${state.id}`, {
    status, headers: { "X-Error-Code": code, "X-Request-ID": state.id },
  });
}

async function parseForm(state: RequestState) {
  const suppliedOrigin = state.request.headers.get("Origin");
  const fetchSite = state.request.headers.get("Sec-Fetch-Site");
  if ((suppliedOrigin && suppliedOrigin !== "null" && suppliedOrigin !== state.origin) ||
    (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
    throw formRejection(state, 403, "form_origin_forbidden", "別のサイトからの送信は受け付けられません。");
  }
  const contentType = state.request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    throw formRejection(state, 415, "form_type_unsupported", "この送信形式には対応していません。");
  }
  const body = await readBodyBytes(state.request.clone(), maxFormBytes);
  if (!body) throw formRejection(state, 413, "form_too_large", "送信内容が大きすぎます。");
  const form = new URLSearchParams(new TextDecoder().decode(body));
  if (!await validCsrf(state, form.get("csrf"))) {
    throw formRejection(state, 403, "form_csrf_invalid", "ページを開き直してから送信してください。");
  }
  form.delete("csrf");
  return form;
}

/** Reads the whole body, or returns null as soon as it exceeds `limit` bytes. */
export async function readBodyBytes(request: Pick<Request, "headers" | "body">, limit: number) {
  if (Number(request.headers.get("Content-Length")) > limit) return null;
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export function actionError(error: unknown) {
  const { message, status } = formError(error);
  return data({ error: message }, { status });
}
