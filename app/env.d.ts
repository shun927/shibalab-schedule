// Optional P1 runtime variables and secrets not required for P0 deployment.
interface Env {
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  OPENAI_API_KEY?: string;
  EVENT_IMPORT_ALLOWLIST?: string;
  GOOGLE_CALENDAR_CLIENT_ID?: string;
  GOOGLE_CALENDAR_CLIENT_SECRET?: string;
  CALENDAR_TOKEN_KEY?: string;
  DISCORD_PUBLIC_KEY?: string;
}
