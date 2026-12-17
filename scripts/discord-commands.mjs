// Registers the slash commands handled by /api/v1/webhooks/discord (bulk overwrite, so removed commands disappear too).
// Usage: pnpm discord:commands [--guild <guild_id>]
// Reads DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN from the environment or .dev.vars.

const args = process.argv.slice(2);
const guild = args[0] === "--guild" ? args[1] : undefined;
const snowflake = /^\d{17,20}$/;
if (args.length && (args.length !== 2 || !snowflake.test(guild ?? ""))) {
  console.error("Usage: pnpm discord:commands [--guild <guild_id>]");
  process.exit(1);
}
const applicationId = process.env.DISCORD_APPLICATION_ID?.trim() ?? "";
const token = process.env.DISCORD_BOT_TOKEN?.trim();
if (!snowflake.test(applicationId) || !token) {
  console.error("Set DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN (for example in .dev.vars).");
  process.exit(1);
}

// Global commands run only in servers (context 0) for guild installs (integration type 0); guild commands are already scoped.
const scope = guild ? {} : { contexts: [0], integration_types: [0] };
const commands = [
  {
    name: "schedule", name_localizations: { ja: "予定" },
    description: "Show confirmed plans for the next 30 days",
    description_localizations: { ja: "今後30日の確定予定を表示します" },
    ...scope,
  },
  {
    name: "link", name_localizations: { ja: "連携" },
    description: "Link this channel to a circle",
    description_localizations: { ja: "このチャンネルをサークルと連携します" },
    default_member_permissions: String(1 << 5), // MANAGE_GUILD; the Worker checks it again.
    options: [{
      type: 3, name: "code", name_localizations: { ja: "コード" }, required: true, min_length: 10, max_length: 16,
      description: "Link code issued on the members page",
      description_localizations: { ja: "メンバー画面で発行した連携コード" },
    }],
    ...scope,
  },
];

const base = `https://discord.com/api/v10/applications/${applicationId}`;
const response = await fetch(guild ? `${base}/guilds/${guild}/commands` : `${base}/commands`, {
  method: "PUT",
  headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(commands),
});
if (!response.ok) {
  console.error(`Discord API ${response.status}: ${await response.text()}`);
  process.exit(1);
}
const registered = await response.json();
console.log(`Registered ${registered.map(command => "/" + command.name).join(", ")} ${guild ? `in guild ${guild}` : "globally"}.`);
