-- P1: AI input assistance (budget + temporary URL import drafts) and Google Calendar integration (OAuth, FreeBusy, Outbox sync).

create table ai_usage (
  day text not null check (length(day) = 10),
  feature text not null check (feature in ('event_import', 'poll_text')),
  calls integer not null default 0 check (calls >= 0),
  primary key (day, feature)
) strict;

create table event_imports (
  id text not null primary key,
  circle_id text not null references circles(id) on delete cascade,
  created_by text not null,
  source_provider text not null default 'web' check (source_provider in ('web', 'discord', 'line', 'mcp')),
  source_url text not null check (length(source_url) <= 2048 and source_url like 'https://%'),
  dedupe_key text not null check (length(dedupe_key) <= 128),
  draft text not null check (json_valid(draft)),
  expires_at integer not null,
  foreign key (circle_id, created_by) references memberships(circle_id, user_id) on delete cascade
) strict;
create index event_imports_by_expiry on event_imports(expires_at);
create index event_imports_by_circle_dedupe on event_imports(circle_id, dedupe_key);

create table jobs (
  id text not null primary key,
  kind text not null check (kind in ('calendar_sync', 'calendar_cleanup', 'availability_refresh')),
  dedupe_key text not null unique,
  circle_id text,
  result_sink text not null default 'none' check (result_sink in ('none', 'web', 'discord', 'line')),
  payload text not null default '{}' check (json_valid(payload)),
  state text not null default 'pending' check (state in ('pending', 'running', 'done', 'dead')),
  dirty integer not null default 0 check (dirty in (0, 1)),
  attempts integer not null default 0 check (attempts >= 0),
  run_after integer not null,
  lease_until integer,
  last_error text check (last_error is null or length(last_error) <= 64),
  updated_at integer not null default (cast(unixepoch('subsec') * 1000 as integer))
) strict;
create index jobs_due on jobs(run_after) where state in ('pending', 'running');
create index jobs_cleanup on jobs(updated_at) where state in ('done', 'dead');

create table calendar_oauth_flows (
  state_hash text not null primary key check (length(state_hash) = 64 and state_hash not glob '*[^0-9a-f]*'),
  user_id text not null references profiles(id) on delete cascade,
  session_hash text not null references sessions(token_hash) on delete cascade,
  circle_id text not null references circles(id) on delete cascade,
  grant_kind text not null check (grant_kind in ('freebusy', 'write')),
  verifier text not null,
  next_path text not null,
  expires_at integer not null
) strict;
create index calendar_oauth_flows_by_expiry on calendar_oauth_flows(expires_at);

create table calendar_connections (
  id text not null primary key,
  user_id text not null unique references profiles(id) on delete cascade,
  google_sub text not null,
  account_label text not null default '' check (length(account_label) <= 254),
  scopes text not null default '[]' check (json_valid(scopes)),
  token_ct text not null,
  key_version integer not null default 1 check (key_version >= 1),
  sync_calendar_id text,
  sync_mode text not null default 'off' check (sync_mode in ('off', 'not_declined', 'going')),
  status text not null default 'active' check (status in ('active', 'needs_reauth')),
  last_synced_at integer,
  updated_at integer not null default (cast(unixepoch('subsec') * 1000 as integer))
) strict;

create table calendar_preferences (
  circle_id text not null,
  user_id text not null,
  share_availability integer not null default 0 check (share_availability in (0, 1)),
  primary key (circle_id, user_id),
  foreign key (circle_id, user_id) references memberships(circle_id, user_id) on delete cascade
) strict;

create table calendar_syncs (
  activity_id text not null references activities(id) on delete cascade,
  connection_id text not null references calendar_connections(id) on delete cascade,
  calendar_id text not null,
  google_event_id text not null check (length(google_event_id) between 5 and 128),
  synced_signature text not null default '',
  present integer not null default 0 check (present in (0, 1)),
  sync_status text not null default 'pending' check (sync_status in ('pending', 'synced', 'failed', 'needs_reauth')),
  updated_at integer not null default (cast(unixepoch('subsec') * 1000 as integer)),
  primary key (activity_id, connection_id)
) strict;

create table poll_availability (
  poll_id text not null references polls(id) on delete cascade,
  slot_id text not null,
  user_id text not null references profiles(id) on delete cascade,
  free integer not null check (free in (0, 1)),
  checked_at integer not null default (cast(unixepoch('subsec') * 1000 as integer)),
  primary key (slot_id, user_id),
  foreign key (poll_id, slot_id) references poll_slots(poll_id, id) on delete cascade
) strict;
create index poll_availability_by_poll on poll_availability(poll_id);
