create table feedback (
  id integer primary key,
  circle_id text not null,
  user_id text not null,
  body text not null check (length(body) between 1 and 2000),
  created_at integer not null,
  foreign key (circle_id, user_id) references memberships(circle_id, user_id)
);
create index feedback_inbox on feedback(circle_id, id);
create index feedback_sender on feedback(circle_id, user_id, created_at);
create index feedback_expiry on feedback(created_at);
