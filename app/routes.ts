import { index, route } from "@react-router/dev/routes";
import type { RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("login", "routes/login.tsx"),
  route("auth/google/callback", "routes/callback.ts"),
  route("auth/google-calendar/start", "routes/calendar-oauth-start.ts"),
  route("auth/google-calendar/callback", "routes/calendar-oauth-callback.ts"),
  route("logout", "routes/logout.ts"),
  route("invite/:token", "routes/invite.tsx"),
  route("api/v1/webhooks/discord", "routes/discord-webhook.ts"),
  route("p/:token", "routes/guest.tsx"),
  route("c/:circleId", "routes/circle.tsx", [
    index("routes/calendar.tsx"),
    route("events/:eventId?", "routes/events.tsx"),
    route("polls/:pollId?", "routes/polls.tsx"),
    route("activities/:activityId", "routes/activity.tsx"),
    route("activities/:activityId/calendar.ics", "routes/ics.ts"),
    route("members", "routes/members.tsx"),
    route("feedback", "routes/feedback.tsx"),
    route("settings", "routes/settings.tsx"),
  ]),
] satisfies RouteConfig;
