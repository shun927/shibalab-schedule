import { createRequestHandler, RouterContextProvider } from "react-router";
import { createRequestState, readForm, requestContext } from "../app/lib/request.server";
import { resolveRuntimeConfig } from "../app/lib/runtime-config.server";
import { DatabaseError } from "../app/lib/db.server";
import { runDueJobs } from "../app/lib/jobs.server";
import { expireP1Records, expireRecords } from "../app/lib/retention.server";

const handle = createRequestHandler(() => import("virtual:react-router/server-build"), import.meta.env.MODE);

function responseHeaders(response: Response, requestId: string) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  response.headers.set("X-Request-ID", requestId);
  return response;
}

function routeName(path: string) {
  if (path === "/api" || path.startsWith("/api/")) return "api";
  if (path.startsWith("/p/")) return "guest_poll";
  if (path.startsWith("/invite/")) return "invite";
  if (path.startsWith("/auth/")) return "oauth";
  if (path.startsWith("/c/")) return "circle";
  if (path === "/login" || path === "/logout") return "session";
  return "other";
}

export default {
  async fetch(request, env, ctx) {
    const requestId = crypto.randomUUID();
    const path = new URL(request.url).pathname;
    const runtime = resolveRuntimeConfig(request.url, env);
    if ("issue" in runtime) {
      if (runtime.status === 503) console.error(JSON.stringify({ event: "application_config_invalid", requestId, reason: runtime.issue }));
      const headers = runtime.status === 503 ? { "Retry-After": "60" } : undefined;
      return responseHeaders(new Response(request.method === "HEAD" ? null : "サービスに接続できません。", { status: runtime.status, headers }), requestId);
    }
    if (path === "/healthz" && (request.method === "GET" || request.method === "HEAD")) {
      const health = request.method === "HEAD" ? new Response(null) : Response.json({ status: "ok" });
      return responseHeaders(health, requestId);
    }
    const state = createRequestState(request, env, runtime.origin, requestId, promise => ctx.waitUntil(promise));
    const context = new RouterContextProvider();
    context.set(requestContext, state);
    let result: Response;
    try {
      if (request.method === "POST" && path !== "/api" && !path.startsWith("/api/")) await readForm(state);
      result = await handle(request, context);
    } catch (error) {
      result = error instanceof Response ? error : new Response("処理を完了できませんでした。", {
        status: error instanceof DatabaseError ? error.status : 500,
      });
    }
    const response = responseHeaders(new Response(result.body, result), requestId);
    for (const cookie of state.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
    if (runtime.production) response.headers.set("Strict-Transport-Security", "max-age=31536000");
    response.headers.set("Content-Security-Policy", [
      "default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self' https://accounts.google.com",
      `script-src 'self' 'nonce-${state.nonce}' https://challenges.cloudflare.com`,
      "frame-src https://challenges.cloudflare.com", "connect-src 'self' https://challenges.cloudflare.com",
      "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self' data:",
    ].join("; "));
    if (response.status >= 500) {
      if (response.status === 503) response.headers.set("Retry-After", "60");
      console.error(JSON.stringify({ event: "request_failed", requestId, route: routeName(path), status: response.status }));
    }
    return response;
  },
  async scheduled(event, env) {
    try {
      const due = await runDueJobs(env, { limit: 10 });
      const tick = new Date(event.scheduledTime);
      // Run hourly retention at :15 (and 90-day guest retention once daily at 18:15 UTC / 03:15 JST) to keep D1 Free reads low.
      if (tick.getUTCMinutes() === 15) {
        const guests = tick.getUTCHours() === 18;
        const counts = await expireRecords(env.DB, { guests });
        const p1Counts = await expireP1Records(env.DB);
        console.log(JSON.stringify({ event: "retention_completed", ...counts, ...p1Counts, jobsProcessed: due.processed, jobsSucceeded: due.succeeded }));
      } else if (due.processed > 0) {
        console.log(JSON.stringify({ event: "jobs_completed", ...due }));
      }
    } catch {
      console.error(JSON.stringify({ event: "scheduled_failed" }));
      throw new Error("Scheduled maintenance failed");
    }
  },
} satisfies ExportedHandler<Env>;
