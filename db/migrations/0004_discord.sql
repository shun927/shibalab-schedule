-- P1: Discord HTTP interactions (one-time link codes, guild/channel links, interaction dedupe).

create table discord_link_codes (
  code_hash text not null primary key check (length(code_hash) = 64 and code_hash not glob '*[^0-9a-f]*'),
  circle_id text not null references circles(id) on delete cascade,
  created_by text not null,
  expires_at integer not null,
  foreign key (circle_id, created_by) references memberships(circle_id, user_id) on delete cascade
) strict;
create index discord_link_codes_by_expiry on discord_link_codes(expires_at);

create table discord_channels (
  channel_id text not null primary key check (length(channel_id) between 17 and 20 and channel_id not glob '*[^0-9]*'),
  guild_id text not null check (length(guild_id) between 17 and 20 and guild_id not glob '*[^0-9]*'),
  circle_id text not null references circles(id) on delete cascade,
  channel_name text not null default '' check (length(channel_name) <= 100),
  linked_at integer not null default (cast(unixepoch('subsec') * 1000 as integer))
) strict;
create index discord_channels_by_circle on discord_channels(circle_id);

create table discord_interactions (
  id text not null primary key check (length(id) between 17 and 20 and id not glob '*[^0-9]*'),
  received_at integer not null default (cast(unixepoch('subsec') * 1000 as integer))
) strict;
create index discord_interactions_by_time on discord_interactions(received_at);
