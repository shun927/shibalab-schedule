import { redirect, redirectDocument } from "react-router";
import type { Route } from "./+types/login";
import { Feedback, PublicPage } from "../components/common";
import { Form } from "../components/form";
import { verifiedUser } from "../lib/access.server";
import { googleConfigured, googleStart, safeNext } from "../lib/google.server";
import { readForm, requestContext } from "../lib/request.server";
import { configuredDomains } from "../lib/runtime-config.server";
import { devLoginEnabled, startDevSession } from "../lib/session.server";

export async function loader({ context, request }: Route.LoaderArgs) {
  const state = context.get(requestContext);
  const params = new URL(request.url).searchParams;
  const next = safeNext(params.get("next"));
  if (await verifiedUser(state)) throw redirect(next);
  const domains = configuredDomains(state.env.ALLOWED_GOOGLE_HOSTED_DOMAINS);
  return { ready: googleConfigured(state), devLogin: devLoginEnabled(state.env), domains, next, failed: params.has("failed") };
}

export async function action({ context }: Route.ActionArgs) {
  const state = context.get(requestContext);
  const form = await readForm(state);
  const next = safeNext(form.get("next"));
  if (form.get("intent") === "dev") {
    await startDevSession(state);
    return redirect(next, { status: 303 });
  }
  return redirectDocument(await googleStart(state, next));
}

export default function Login({ loaderData }: Route.ComponentProps) {
  const domainLabel = loaderData.domains.length ? `（${loaderData.domains.map(domain => `@${domain}`).join(" / ")}）` : "";
  return <PublicPage><section className="public-card login-card">
    <h1>ログイン</h1>
    <p className="muted">招待されたメンバー向けのサークル予定管理です。大学の Google アカウント{domainLabel}でログインしてください。</p>
    {!loaderData.ready && <p className="feedback">大学 Google の接続設定が必要です。</p>}
    <Feedback message={loaderData.failed
      ? `大学 Google アカウント${domainLabel}の認証を完了できませんでした。個人アカウントを選んだ場合は大学アカウントでやり直してください。LINE・Discord 内ブラウザで開いている場合は、外部ブラウザで開き直してください。`
      : undefined} />
    <Form method="post" reloadDocument>
      <input type="hidden" name="next" value={loaderData.next} />
      <button type="submit" className="button primary login-submit" disabled={!loaderData.ready}>Google でログイン</button>
    </Form>
    {loaderData.devLogin && <Form method="post">
      <input type="hidden" name="next" value={loaderData.next} />
      <button type="submit" name="intent" value="dev" className="button secondary login-submit">開発用ログイン（ローカル専用）</button>
    </Form>}
  </section></PublicPage>;
}
