-- v142: activate "inactive" (pending) warranties from the back end, counting
-- from each unit's INSTALLED date.
--
-- A pending warranty is a unit the installer finished, but whose customer has
-- not scanned the QR sticker yet. Today only that scan activates it, and the
-- 2-year warranty then starts on the scan day. This activates them without the
-- scan: warranty starts on the install date.
--
-- Install date = the linked booking's installed_at (Riyadh date); if the unit
-- has no linked booking, its own registration_date.
--   registration_date = install date
--   warranty_expiry   = install date + the product's warranty days (default 730)
--   filter / service  = kept as they are; only filled in (install date + days)
--                       if they were empty
--   status            = 'active', activated_by = 'admin (back end)'
--
-- A backup of every changed row goes to warranties_v142_backup, so the undo
-- file can put it back exactly. No customer or booking row is touched.
--
-- STEP 1 — look first (changes nothing). Check dates and counts:
--   SELECT w.id, c.name, c.phone, w.product_type, w.registration_date AS old_registration,
--          COALESCE((b.installed_at AT TIME ZONE 'Asia/Riyadh')::date, w.registration_date) AS install_date,
--          COALESCE(pm.warranty_interval_days, 730) AS warranty_days,
--          COALESCE((b.installed_at AT TIME ZONE 'Asia/Riyadh')::date, w.registration_date)
--            + COALESCE(pm.warranty_interval_days, 730) AS new_warranty_expiry
--     FROM warranties w
--     LEFT JOIN customers c ON c.id = w.customer_id
--     LEFT JOIN bookings b ON b.id = w.booking_id
--     LEFT JOIN product_models pm ON pm.model_name = w.product_type
--    WHERE w.status = 'pending'
--    ORDER BY install_date;
--
-- STEP 2 — run everything below.

CREATE TABLE IF NOT EXISTS warranties_v142_backup AS
  SELECT id, status, registration_date, filter_expiry, service_expiry, warranty_expiry,
         activated_by, activated_at
    FROM warranties WHERE false;

INSERT INTO warranties_v142_backup
  SELECT id, status, registration_date, filter_expiry, service_expiry, warranty_expiry,
         activated_by, activated_at
    FROM warranties
   WHERE status = 'pending'
     AND id NOT IN (SELECT id FROM warranties_v142_backup);

UPDATE warranties w
   SET status            = 'active',
       registration_date = x.install_date,
       warranty_expiry   = x.install_date + x.warranty_days,
       filter_expiry     = COALESCE(w.filter_expiry,  x.install_date + x.filter_days),
       service_expiry    = COALESCE(w.service_expiry, x.install_date + x.service_days),
       activated_by      = 'admin (back end)',
       activated_at      = now()
  FROM (
    SELECT w2.id,
           COALESCE((b.installed_at AT TIME ZONE 'Asia/Riyadh')::date, w2.registration_date) AS install_date,
           COALESCE(pm.filter_interval_days, 90)    AS filter_days,
           COALESCE(pm.service_interval_days, 365)  AS service_days,
           COALESCE(pm.warranty_interval_days, 730) AS warranty_days
      FROM warranties w2
      LEFT JOIN bookings b        ON b.id = w2.booking_id
      LEFT JOIN product_models pm ON pm.model_name = w2.product_type
     WHERE w2.status = 'pending'
  ) x
 WHERE w.id = x.id
   AND w.status = 'pending';

-- STEP 3 — check (should be 0 pending left, N rows activated by the back end):
--   SELECT status, count(*) FROM warranties GROUP BY status;
--   SELECT count(*) FROM warranties WHERE activated_by = 'admin (back end)';
-- Undo: v142_activate_inactive_warranties_undo.sql
