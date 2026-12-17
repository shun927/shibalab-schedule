import { data, Link, redirect } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/invite";
import { Feedback, PublicPage } from "../components/common";
import { Form } from "../components/form";
import { requireUser } from "../lib/access.server";
import { acceptInvite, inviteStatus } from "../lib/members.server";
import { actionError, readForm, requestContext, tokenHash, validToken } from "../lib/request.server";

export async function loader({ context, params }: Route.LoaderArgs) {
  if (!validToken(params.token)) throw new Response(null, { status: 404 });
  const state = context.get(requestContext);
  const user = await requireUser(state, `/invite/${params.token}`);
  // GET only reads the invite. The token is consumed by the POST below.
  const status = await inviteStatus(state.env.DB, user, await tokenHash(params.token));
  if (status?.state === "member") throw redirect(status.active ? `/c/${status.circleId}` : "/");
  if (!status) return data({ name: user.name, circleName: "", available: false }, { status: 404 });
  return { name: user.name, circleName: status.circleName, available: true };
}

export async function action({ context, params }: Route.ActionArgs) {
  if (!validToken(params.token)) throw new Response(null, { status: 404 });
  const state = context.get(requestContext);
  const values = await readForm(state);
  const user = await requireUser(state, `/invite/${params.token}`);
  const result = z.string().trim().min(1).max(80).safeParse(values.get("name"));
  if (!result.success) return data({ error: "表示名を入力してください。" }, { status: 400 });
  try {
    const circleId = await acceptInvite(state.env.DB, user, await tokenHash(params.token), result.data);
    return redirect(circleId ? `/c/${circleId}` : "/", { status: 303 });
  } catch (error) { return actionError(error); }
}

export default function Invite({ loaderData, actionData }: Route.ComponentProps) {
  if (!loaderData.available) return <PublicPage><section className="public-card">
    <h1>招待を受ける</h1>
    <p className="feedback" role="status">この招待リンクは利用できません。</p>
    <div><Link className="button secondary" to="/">トップへ</Link></div>
  </section></PublicPage>;
  return <PublicPage><section className="public-card">
    <h1>{loaderData.circleName} に参加</h1>
    <p>サークル内で表示する名前を入力すると、すぐに予定を閲覧・回答できます。</p>
    <Feedback message={actionData?.error} />
    <Form method="post" className="stack">
      <label className="field-label" htmlFor="invite-display-name">
        <span className="label-text">表示名</span>
        <input
          id="invite-display-name"
          name="name"
          autoComplete="name"
          enterKeyHint="done"
          required
          maxLength={80}
          defaultValue={loaderData.name}
          aria-invalid={actionData?.error ? true : undefined}
        />
      </label>
      <div><button type="submit" className="button primary">参加する</button></div>
    </Form>
  </section></PublicPage>;
}
