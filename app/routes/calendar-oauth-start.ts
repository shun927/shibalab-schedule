import { redirect } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/calendar-oauth-start";
import { requireUser } from "../lib/access.server";
import { ids } from "../lib/forms";
import { startCalendarOAuth } from "../lib/google-calendar.server";
import { readForm, requestContext } from "../lib/request.server";

export async function action({ context }: Route.ActionArgs) {
  const state = context.get(requestContext);
  const actor = await requireUser(state);
  const form = await readForm(state);
  const circleId = ids.parse(form.get("circle_id"));
  const grant = z.enum(["freebusy", "write"]).parse(form.get("grant"));
  const next = `/c/${circleId}/settings`;
  return redirect(await startCalendarOAuth(state, actor, circleId, grant, next), { status: 303 });
}
