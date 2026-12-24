-- Multi-turn agent conversation memory and human-in-the-loop proposed actions.
-- Idempotent for both Manual Mode (initSchema) and Easy Mode (Amplify migrations).

create table if not exists public.agent_sessions (
  session_id  text primary key,
  owner_name  text check (char_length(owner_name) <= 40),
  history     jsonb not null default '[]'::jsonb,
  updated_at  timestamptz not null default now()
);

create table if not exists public.agent_actions (
  id          bigint generated always as identity primary key,
  action_type text not null check (action_type in ('propose_claim', 'flag_duplicate', 'escalate_security', 'match_watch')),
  dedupe_key  text unique,
  title       text not null check (char_length(title) between 1 and 160),
  rationale   text not null check (char_length(rationale) between 1 and 320),
  confidence  integer not null default 70 check (confidence between 0 and 100),
  payload     jsonb not null default '{}'::jsonb,
  status      text not null default 'pending' check (status in ('pending', 'approved', 'dismissed')),
  item_id     bigint references public.items(id) on delete cascade,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);

create index if not exists agent_actions_status_idx on public.agent_actions (status, created_at desc);

alter table public.agent_sessions enable row level security;
alter table public.agent_actions enable row level security;
