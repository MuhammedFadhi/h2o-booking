-- v131: SMS template master — editable per-kind/timing templates for reminder SMS.
-- Run once in Supabase SQL editor (dev first, then prod).
-- After running, the Templates tab in SMS Reminders becomes active.

create table if not exists sms_templates (
  id         serial primary key,
  kind       text        not null,   -- 'filter' | 'service' | 'warranty'
  timing     text        not null,   -- 'due' | 'late'
  body       text        not null,
  updated_at timestamptz not null default now(),
  updated_by text,
  unique (kind, timing)
);

-- RLS: anyone can read; only service_role (admin) can write.
alter table sms_templates enable row level security;

create policy "admin read sms_templates"  on sms_templates for select using (true);
create policy "admin write sms_templates" on sms_templates for all
  using (auth.role() = 'service_role');
