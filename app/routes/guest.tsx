import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { data, redirect } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/guest";
import { Feedback, PublicPage } from "../components/common";
import { Form } from "../components/form";
import { Turnstile } from "../components/turnstile";
import { VotingFields } from "../components/voting";
import { formatInstant, formatSlot, readVotes } from "../lib/schedule";
import type { Votes } from "../lib/schedule";
import { verifiedUser } from "../lib/access.server";
import { guestMemberLink, guestPoll } from "../lib/poll-read.server";
import { formError, randomToken, readForm, requestContext, tokenHash, validToken } from "../lib/request.server";
import type { RequestState } from "../lib/request.server";
import { isTurnstileTestKey } from "../lib/runtime-config.server";
import { guestVote } from "../lib/vote.server";

const editCookie = "guest-response";
const turnstileTestSite = "1x00000000000000000000AA";
const turnstileTestSecret = "1x0000000000000000000000000000000AA";

function testSite(state: RequestState) {
  return !state.secure && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(state.origin).hostname)
    && state.env.TURNSTILE_SITE_KEY === turnstileTestSite && state.env.TURNSTILE_SECRET_KEY === turnstileTestSecret;
}

function guestKeysConfigured(state: RequestState) {
  const { TURNSTILE_SITE_KEY: site, TURNSTILE_SECRET_KEY: secret } = state.env;
  return !!(site && secret && (testSite(state) || (!isTurnstileTestKey(site) && !isTurnstileTestKey(secret))));
}

async function verifyTurnstile(state: RequestState, token: string) {
  const secret = state.env.TURNSTILE_SECRET_KEY;
  if (!secret || !guestKeysConfigured(state) || !token || token.length > 2048) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    const ip = state.request.headers.get("CF-Connecting-IP");
    if (ip) body.set("remoteip", ip);
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return false;
    const result = await response.json() as { success?: boolean; action?: string; hostname?: string };
    return result.success === true && (testSite(state) || (result.action === "guest_vote" && result.hostname === new URL(state.origin).hostname));
  } catch {
    return false;
  }
}

const clientKey = (state: RequestState) => state.request.headers.get("CF-Connecting-IP") ?? "local";

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const state = context.get(requestContext);
  if (!validToken(params.token)) throw new Response(null, { status: 404 });
  if (!(await state.env.GUEST_READ_LIMIT.limit({ key: clientKey(state) })).success) throw new Response(null, { status: 429 });
  const editing = state.cookies.get(editCookie);
  const hash = await tokenHash(params.token);
  const poll = await guestPoll(state.env.DB, hash, validToken(editing) ? await tokenHash(editing) : null);
  if (!poll) throw new Response(null, { status: 404 });
  const actor = await verifiedUser(state);
  const memberLink = actor ? await guestMemberLink(state.env.DB, actor.id, hash) : null;
  if (poll.accepting && !validToken(editing)) {
    state.writeCookie(editCookie, randomToken(), `/p/${params.token}`, 90 * 86_400);
  }
  const query = new URL(request.url).searchParams;
  return { poll, sitekey: guestKeysConfigured(state) ? state.env.TURNSTILE_SITE_KEY : null,
    saved: poll.name !== null && query.get("saved") === "1", editing: query.get("edit") === "1",
    memberLink, token: params.token };
}

export async function action({ context, params }: Route.ActionArgs) {
  const state = context.get(requestContext);
  if (!validToken(params.token)) throw new Response(null, { status: 404 });
  const form = await readForm(state);
  const hash = await tokenHash(params.token);
  const [client, link] = await Promise.all([
    state.env.GUEST_WRITE_LIMIT.limit({ key: clientKey(state) }), state.env.GUEST_POLL_WRITE_LIMIT.limit({ key: hash }),
  ]);
  let votes: Votes = {};
  const name = (form.get("name") ?? "").slice(0, 80);
  try {
    votes = readVotes(form);
    if (!client.success || !link.success) return data({ error: "送信が集中しています。少し待ってからお試しください。", name, votes }, { status: 429 });
    if (!z.string().trim().min(1).max(80).safeParse(form.get("name")).success) {
      return data({ error: "名前を入力してください。", name, votes }, { status: 400 });
    }
    if (!Object.keys(votes).length) return data({ error: "候補を1件以上選んでください。", name, votes }, { status: 400 });
    const editing = state.cookies.get(editCookie);
    if (!validToken(editing)) return data({ error: "同じブラウザでリンクを開き直してください。", name, votes }, { status: 400 });
    if (!await verifyTurnstile(state, form.get("cf-turnstile-response") ?? "")) {
      return data({ error: "本人確認に失敗しました。確認をやり直してください。", name, votes }, { status: 400 });
    }
    await guestVote(state.env.DB, hash, await tokenHash(editing), name.trim(), votes);
    return redirect(`/p/${params.token}?saved=1`, { status: 303 });
  } catch (error) {
    const failure = formError(error);
    return data({ error: failure.message, name, votes }, { status: failure.status });
  }
}

export function meta({ loaderData }: Route.MetaArgs) {
  const poll = loaderData?.poll;
  if (!poll) {
    return [
      { title: "ShibaLab Schedule" },
      { property: "og:title", content: "ShibaLab Schedule" },
      { name: "robots", content: "noindex, nofollow" },
    ];
  }
  if (!poll.accepting) {
    return [
      { title: "回答受付終了 | ShibaLab Schedule" },
      { property: "og:title", content: "回答受付は終了しました | ShibaLab Schedule" },
      { name: "robots", content: "noindex, nofollow" },
    ];
  }
  const title = `${poll.title} の日程調整`;
  const firstSlot = poll.slots[0] ? formatSlot(poll.slots[0]) : "";
  const slotSummary = poll.slots.length > 1 ? `${firstSlot} ほか${poll.slots.length - 1}件` : firstSlot || `候補 ${poll.slots.length}件`;
  const description = `${slotSummary} · 締切 ${formatInstant(poll.deadline)}`;
  return [
    { title: `${title} | ShibaLab Schedule` },
    { property: "og:type", content: "website" },
    { property: "og:site_name", content: "ShibaLab Schedule" },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    { name: "description", content: description },
    { name: "twitter:card", content: "summary" },
    { name: "robots", content: "noindex, nofollow" },
  ];
}

export default function Guest({ loaderData: { poll, sitekey, saved, editing, memberLink, token }, actionData }: Route.ComponentProps) {
  const votes = actionData?.votes ?? poll.votes;
  const canRespond = poll.accepting && !!sitekey;
  const showForm = canRespond && (editing || !poll.name || !!actionData?.error);
  const [answered, setAnswered] = useState(() => poll.slots.filter(slot => votes[slot.id]).length);
  const [verificationNeeded, setVerificationNeeded] = useState(false);
  const verification = useRef<HTMLDivElement>(null);
  const confirmation = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (saved && !showForm && !actionData?.error) confirmation.current?.focus();
  }, [saved, showForm, actionData?.error]);

  const countAnswers = (values: FormData) => poll.slots.filter(slot => values.get(`vote:${slot.id}`)).length;

  function updateProgress(event: FormEvent<HTMLFormElement>) {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== "radio") return;
    setAnswered(countAnswers(new FormData(event.currentTarget)));
  }

  function checkVerification(event: FormEvent<HTMLFormElement>) {
    const values = new FormData(event.currentTarget);
    if (!countAnswers(values) || values.get("cf-turnstile-response")) return;
    event.preventDefault();
    setVerificationNeeded(true);
    verification.current?.focus();
  }

  const loginHref = `/login?${new URLSearchParams({ next: `/p/${token}` })}`;
  const headerStatus = memberLink
    ? <a className="header-status-chip is-logged-in" href={memberLink.href}>
      <span className="status-dot" aria-hidden="true" />
      <span className="status-name">ログイン中 · {memberLink.displayName}</span>
    </a>
    : <span className="header-status-chip">ゲスト</span>;

  return <PublicPage status={headerStatus}><section className="public-card guest-card">
    <h1>{poll.title}</h1>
    {poll.description && <p className="prose-text">{poll.description}</p>}
    <p className="muted">回答締切 <time dateTime={poll.deadline}>{formatInstant(poll.deadline)}</time><span className="tz-note">（日本時間）</span></p>
    {memberLink ? (
      <p className="guest-account-bar">
        <span>ログイン中（{memberLink.displayName}）です。アカウントに記録して集計も見る場合は</span>
        <a href={memberLink.href}>メンバー画面で回答</a>
        <span>してください。</span>
      </p>
    ) : (
      <p className="guest-account-bar">
        <span>登録不要で回答できます（このブラウザに記録され、開き直せば変更できます）。サークルメンバーは</span>
        <a href={loginHref}>ログイン</a>
        <span>すると別端末からも確認・変更できます。</span>
      </p>
    )}
    <Feedback message={actionData?.error} />
    {poll.name && !showForm && <section className="feedback success stack compact">
      <h2 ref={confirmation} tabIndex={-1}>{saved ? "回答を送信しました" : "回答済み"}</h2>
      <p>{poll.slots.length}件中{answered}件回答済み{canRespond && " · このブラウザから開き直すと締切まで変更できます。"}</p>
      {canRespond && <div><a className="button secondary" href="?edit=1">回答を編集</a></div>}
    </section>}
    {showForm && sitekey && <Form method="post" reloadDocument className="stack guest-form" onChange={updateProgress} onSubmit={checkVerification}>
      {poll.name && <h2>回答を編集</h2>}
      <label className="field-label">
        <span className="label-text">名前<span className="req-mark" aria-hidden="true">*</span></span>
        <input name="name" autoComplete="name" required maxLength={80} placeholder="例：山田" defaultValue={actionData?.name ?? poll.name ?? ""} />
      </label>
      <p className="field-hint">参加できる候補を1件以上選んでください。</p>
      <VotingFields slots={poll.slots} votes={votes} groupByDay />
      <div ref={verification} tabIndex={-1} className="guest-verification">
        {verificationNeeded && <p role="status">本人確認が完了すると、回答を送信できます。</p>}
        <Turnstile sitekey={sitekey} />
      </div>
      <noscript><p>本人確認には JavaScript が必要です。ブラウザの設定を確認してください。</p></noscript>
      <div className="guest-submit">
        <p role="status" aria-atomic="true">{poll.slots.length}件中{answered}件入力</p>
        <button className="button primary" type="submit">{poll.name ? "回答を更新" : "回答する"}</button>
      </div>
    </Form>}
    {!canRespond && <p role="status" className="feedback">{poll.accepting ? "現在は認証を利用できません。主催者にお問い合わせください。" : "回答受付は終了しました。"}</p>}
  </section></PublicPage>;
}
