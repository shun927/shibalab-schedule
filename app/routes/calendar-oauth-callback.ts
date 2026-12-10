import { redirect } from "react-router";
import type { Route } from "./+types/calendar-oauth-callback";
import { requireUser } from "../lib/access.server";
import { completeCalendarOAuth } from "../lib/google-calendar.server";
import { requestContext } from "../lib/request.server";

export async function loader({ context }: Route.LoaderArgs) {
  const state = context.get(requestContext);
  const actor = await requireUser(state);
  const result = await completeCalendarOAuth(state, actor);
  const sep = result.nextPath.includes("?") ? "&" : "?";
  const statusParam = result.ok ? "connected" : result.reason;
  return redirect(`${result.nextPath}${sep}calendar=${statusParam}`, { status: 303 });
}
