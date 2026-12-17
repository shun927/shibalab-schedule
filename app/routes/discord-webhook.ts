import type { Route } from "./+types/discord-webhook";
import { handleDiscordInteraction } from "../lib/discord.server";
import { requestContext } from "../lib/request.server";

export async function action({ context, request }: Route.ActionArgs) {
  const state = context.get(requestContext);
  return handleDiscordInteraction(state.env, request, state.origin);
}
