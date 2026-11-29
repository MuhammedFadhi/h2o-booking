-- SMS Reminders on the LIVE database: one-step install (v123 + v124 + v125).
-- All-or-nothing: if any line fails, nothing is saved. Only ADDS new tables
-- (reminder SMS records + campaigns) and admin-only rules; nothing existing is changed.
-- Run in the Supabase SQL editor of the live project (ykgtrloptgazeqjgxney).

BEGIN;

-- ===================== v123_reminder_sms_log.sql =====================
-- v123: record of every reminder SMS (filter change, annual service, warranty
-- ending) sent from the "SMS Reminders" page. Admin only. Safe to run again.
--
-- One reminder = unit + type + due date. Once it is Sent or Skipped it is never
-- offered again for that date (unique index below), so nobody gets it twice.
-- Failed attempts are kept too (any number), and the row can be retried.
--
-- Undo: DROP TABLE IF EXISTS reminder_sms_log;

CREATE TABLE IF NOT EXISTS reminder_sms_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warranty_id   uuid REFERENCES warranties(id) ON DELETE SET NULL,
  customer_name text,
  phone         text,
  product       text,
  kind          text NOT NULL CHECK (kind IN ('filter','service','warranty')),
  due_date      date NOT NULL,
  message       text,
  status        text NOT NULL CHECK (status IN ('sent','failed','skipped')),
  reason        text,
  sent_by       text DEFAULT (auth.jwt() ->> 'email'),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- A unit's reminder for one due date can be Sent or Skipped only once.
CREATE UNIQUE INDEX IF NOT EXISTS reminder_sms_log_once
  ON reminder_sms_log (warranty_id, kind, due_date) WHERE status IN ('sent','skipped');
CREATE INDEX IF NOT EXISTS reminder_sms_log_created ON reminder_sms_log (created_at DESC);

ALTER TABLE reminder_sms_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS reminder_sms_log_admin_read ON reminder_sms_log;
CREATE POLICY reminder_sms_log_admin_read ON reminder_sms_log
  FOR SELECT TO authenticated USING (public.is_admin());
DROP POLICY IF EXISTS reminder_sms_log_admin_write ON reminder_sms_log;
CREATE POLICY reminder_sms_log_admin_write ON reminder_sms_log
  FOR INSERT TO authenticated WITH CHECK (public.is_admin());
REVOKE ALL ON reminder_sms_log FROM anon;


-- ===================== v124_reminder_sms_campaigns.sql =====================
-- v124: one "campaign" record per press of Send on the SMS Reminders page.
-- Each reminder SMS (reminder_sms_log, v123) points at the campaign it was sent in,
-- and the view adds up total / sent / failed per campaign. Admin only. Needs v123.
-- Safe to run again.
--
-- Undo:
--   DROP VIEW IF EXISTS reminder_sms_campaign_summary;
--   ALTER TABLE reminder_sms_log DROP COLUMN IF EXISTS campaign_id;
--   DROP TABLE IF EXISTS reminder_sms_campaigns; DROP SEQUENCE IF EXISTS reminder_sms_campaign_seq;

CREATE SEQUENCE IF NOT EXISTS reminder_sms_campaign_seq;

CREATE TABLE IF NOT EXISTS reminder_sms_campaigns (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_no bigint NOT NULL UNIQUE DEFAULT nextval('reminder_sms_campaign_seq'),
  planned     int NOT NULL DEFAULT 0,
  sent_by     text DEFAULT (auth.jwt() ->> 'email'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE reminder_sms_log ADD COLUMN IF NOT EXISTS campaign_id uuid REFERENCES reminder_sms_campaigns(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS reminder_sms_log_campaign ON reminder_sms_log (campaign_id);

ALTER TABLE reminder_sms_campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS reminder_sms_campaigns_admin_read ON reminder_sms_campaigns;
CREATE POLICY reminder_sms_campaigns_admin_read ON reminder_sms_campaigns
  FOR SELECT TO authenticated USING (public.is_admin());
DROP POLICY IF EXISTS reminder_sms_campaigns_admin_write ON reminder_sms_campaigns;
CREATE POLICY reminder_sms_campaigns_admin_write ON reminder_sms_campaigns
  FOR INSERT TO authenticated WITH CHECK (public.is_admin());
REVOKE ALL ON reminder_sms_campaigns FROM anon;
GRANT USAGE ON SEQUENCE reminder_sms_campaign_seq TO authenticated;

-- One line per campaign with its totals (respects the admin-only rules above).
CREATE OR REPLACE VIEW reminder_sms_campaign_summary WITH (security_invoker = true) AS
SELECT c.id, c.campaign_no, c.created_at, c.sent_by, c.planned,
       count(l.id)                                  AS total,
       count(l.id) FILTER (WHERE l.status = 'sent')   AS sent,
       count(l.id) FILTER (WHERE l.status = 'failed') AS failed,
       count(l.id) FILTER (WHERE l.kind = 'filter')   AS filter_count,
       count(l.id) FILTER (WHERE l.kind = 'service')  AS service_count,
       count(l.id) FILTER (WHERE l.kind = 'warranty') AS warranty_count
FROM reminder_sms_campaigns c
LEFT JOIN reminder_sms_log l ON l.campaign_id = c.id
GROUP BY c.id;


-- ===================== v125_reminder_sms_undo_skip.sql =====================
-- v125: let an admin undo a SKIPPED reminder (e.g. skipped by mistake).
-- Only rows with status 'skipped' can be removed; Sent and Failed records can
-- never be deleted, so the SMS history stays complete. The reminder then shows
-- again under "To send". Needs v123. Safe to run again.
--
-- Undo: DROP POLICY IF EXISTS reminder_sms_log_admin_undo_skip ON reminder_sms_log;

DROP POLICY IF EXISTS reminder_sms_log_admin_undo_skip ON reminder_sms_log;
CREATE POLICY reminder_sms_log_admin_undo_skip ON reminder_sms_log
  FOR DELETE TO authenticated USING (public.is_admin() AND status = 'skipped');


COMMIT;

-- Check (should show 2 tables and 1 view):
-- SELECT to_regclass('public.reminder_sms_log'), to_regclass('public.reminder_sms_campaigns'), to_regclass('public.reminder_sms_campaign_summary');
