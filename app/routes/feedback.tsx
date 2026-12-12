import { useEffect, useRef } from "react";
import { Link, useNavigation } from "react-router";
import type { Route } from "./+types/feedback";
import { Feedback, PageTitle, StatusMessage } from "../components/common";
import { Form } from "../components/form";
import { membership } from "../lib/access.server";
import { listFeedback, submitFeedback } from "../lib/feedback.server";
import { actionError, readForm } from "../lib/request.server";
import { formatInstant } from "../lib/schedule";

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const { state, actor, circle } = await membership(context, params.circleId);
  const before = Number(new URL(request.url).searchParams.get("before"));
  const older = Number.isSafeInteger(before) && before > 0;
  const inbox = circle.role === "member" ? null
    : await listFeedback(state.env.DB, actor, circle.id, older ? before : Number.MAX_SAFE_INTEGER);
  return { circle, inbox, older };
}

export async function action({ context, params }: Route.ActionArgs) {
  const { state, actor, circle } = await membership(context, params.circleId);
  const form = await readForm(state);
  try {
    await submitFeedback(state.env.DB, actor, circle.id, form.get("body") ?? "");
    return { sent: crypto.randomUUID() };
  } catch (error) {
    return actionError(error);
  }
}

export default function Suggestions({ loaderData: { circle, inbox, older }, actionData }: Route.ComponentProps) {
  const busy = useNavigation().state !== "idle";
  const sent = actionData && "sent" in actionData ? actionData.sent : undefined;
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (sent && field.current) field.current.value = ""; }, [sent]);
  return <div className="workspace-page narrow-page stack">
    <PageTitle title="改善提案・不具合の報告" />
    <Form method="post" action="." className="stack compact form-panel">
      <p id="recipient">{circle.name} の管理者に「{circle.display_name}」の名前で届きます。投稿は180日間保存されます。</p>
      <label className="field-label">
        <span>改善してほしいこと・困ったこと（2,000文字以内）</span>
        <textarea ref={field} readOnly={busy} required name="body" rows={6} maxLength={2000} aria-describedby="recipient"
          placeholder="どの画面で、何をしようとしたときに困りましたか？" />
      </label>
      <Feedback message={actionData && "error" in actionData ? actionData.error : undefined} />
      <StatusMessage message={sent ? "管理者に送信しました。ありがとうございます。" : undefined} />
      <div><button type="submit" className="button primary" disabled={busy}>送信する</button></div>
    </Form>
    {inbox && <section className="panel stack compact">
      <h2>届いた投稿</h2>
      {older && <Link to=".">最新の投稿へ</Link>}
      {!inbox.items.length && <p>投稿はありません。</p>}
      {inbox.items.map(row => <article key={row.id} className="stack tight prose-text">
        <h3>{row.display_name} · {formatInstant(new Date(row.created_at).toISOString())}</h3>
        <p>{row.body}</p>
      </article>)}
      {inbox.next && <Link to={"?before=" + inbox.next}>以前の投稿へ</Link>}
    </section>}
  </div>;
}
