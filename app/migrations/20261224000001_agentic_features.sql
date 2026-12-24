-- Add agentic triage metadata, lost watches, and agent activity logs.
-- Idempotent so both Manual Mode (initSchema) and Easy Mode (Amplify migrations) apply cleanly.

alter table public.items
  add column if not exists category text not null default 'other',
  add column if not exists tags text[] not null default '{}',
  add column if not exists ai_summary text,
  add column if not exists ai_safety_note text,
  add column if not exists claim_hint text;

create table if not exists public.lost_watches (
  id              bigint generated always as identity primary key,
  description     text not null check (char_length(description) between 1 and 240),
  category        text,
  location        text check (char_length(location) <= 80),
  owner_name      text check (char_length(owner_name) <= 40),
  keywords        text[] not null default '{}',
  status          text not null default 'watching' check (status in ('watching', 'matched', 'resolved')),
  matched_item_id bigint references public.items(id) on delete set null,
  match_score     integer,
  match_reason    text,
  created_at      timestamptz not null default now()
);

create index if not exists lost_watches_status_idx on public.lost_watches (status, created_at desc);

create table if not exists public.agent_logs (
  id          bigint generated always as identity primary key,
  action      text not null,
  engine      text not null,
  summary     text not null,
  steps       jsonb not null default '[]'::jsonb,
  item_id     bigint references public.items(id) on delete set null,
  created_at  timestamptz not null default now()
);

create index if not exists agent_logs_created_idx on public.agent_logs (created_at desc);

alter table public.lost_watches enable row level security;
alter table public.agent_logs enable row level security;
