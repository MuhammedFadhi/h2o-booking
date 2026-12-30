-- PIR (inspection_reports) access matrix for Admin, Master, installer, staff and anon, BEFORE and AFTER v147.
-- Composed like the other suites: _helpers.sql + _fixtures.sql + this file + ROLLBACK (see run-sql-test.ps1).
-- The phase is detected from the database (v147 column guard trigger present = AFTER), so the same file runs in both phases.
DO $t$
DECLARE
  after boolean;
  i1 uuid := '00000000-0000-0000-0000-0000000000c1'; i2 uuid := '00000000-0000-0000-0000-0000000000c2';
  ad uuid := '00000000-0000-0000-0000-0000000000a6'; mu uuid := '00000000-0000-0000-0000-0000000000a1';
  s1 uuid := '00000000-0000-0000-0000-0000000000a2'; s2 uuid := '00000000-0000-0000-0000-0000000000a3'; s3 uuid := '00000000-0000-0000-0000-0000000000a4';
  b1 uuid; b2 uuid; b3 uuid; b4 uuid; b5 uuid; n int;
BEGIN
  PERFORM itest.su();
  after := EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_bookings_installer_column_guard' AND NOT tgisinternal);
  PERFORM itest.res('P0.00 phase detected: ' || CASE WHEN after THEN 'AFTER v147' ELSE 'BEFORE v147' END, true);

  INSERT INTO auth.users (id, email) VALUES (i1, 'pinst1@test.local'), (i2, 'pinst2@test.local');
  INSERT INTO public.installers (id, name, email, is_active) VALUES (i1, 'P Installer One', 'pinst1@test.local', true), (i2, 'P Installer Two', 'pinst2@test.local', true);
  -- v137 matrix for inspection_reports: SELECT needs one of bookings / customers / inspection_reports; INSERT and UPDATE need inspection_reports; DELETE nobody
  UPDATE public.staff SET sections = ARRAY['bookings','inspection_reports']::text[] WHERE user_id = s1;   -- S1: read + write
  UPDATE public.staff SET sections = ARRAY['leads']::text[] WHERE user_id = s2;                            -- S2: no PIR access at all
  -- S3 keeps the default sections (bookings, customers, ...): read only
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, installer_id, product_model, product_qty)
    VALUES ('P One', '0500000101', current_date, 14, 'upcoming', i1, 'X', 1) RETURNING id INTO b1;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, installer_id, product_model, product_qty)
    VALUES ('P Two', '0500000102', current_date, 15, 'upcoming', i2, 'X', 1) RETURNING id INTO b2;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, installer_id, product_model, product_qty)
    VALUES ('P Three', '0500000103', current_date, 16, 'upcoming', i1, 'X', 1) RETURNING id INTO b3;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, installer_id, product_model, product_qty)
    VALUES ('P Four', '0500000104', current_date, 17, 'upcoming', i2, 'X', 1) RETURNING id INTO b4;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, product_model, product_qty)
    VALUES ('P Five', '0500000105', current_date, 18, 'upcoming', 'X', 1) RETURNING id INTO b5;
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (b1, i1, 'installation', 'submitted'), (b2, i2, 'installation', 'submitted');

  -- ---- Admin (admin_emails) and Master (owner_emails) must keep full access in BOTH phases ------------------------------------
  PERFORM itest.as_user(ad, 'admin@test.local', 'authenticated');
  PERFORM itest.res('P1.01 Admin reads every PIR', (SELECT count(*) FROM public.inspection_reports WHERE booking_id IN (b1, b2)) = 2);
  UPDATE public.inspection_reports SET status = 'submitted' WHERE booking_id = b2; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P1.02 Admin can update another installer''s PIR', n = 1, 'rows=' || n);
  PERFORM itest.ok('P1.03 Admin can create a PIR (reopen / corrections)', format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b5, i1));
  DELETE FROM public.inspection_reports WHERE booking_id = b5; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P1.04 Admin can delete a PIR (dashboard "delete report")', n = 1, 'rows=' || n);
  PERFORM itest.as_user(mu, 'master@test.local', 'authenticated');
  PERFORM itest.res('P1.05 Master Admin reads every PIR', (SELECT count(*) FROM public.inspection_reports WHERE booking_id IN (b1, b2)) = 2);

  -- ---- Installer ---------------------------------------------------------------------------------------------------------------
  PERFORM itest.as_user(i1, 'pinst1@test.local', 'authenticated');
  PERFORM itest.res('P2.01 installer reads their own PIR', (SELECT count(*) FROM public.inspection_reports WHERE booking_id = b1) = 1);
  UPDATE public.inspection_reports SET status = 'submitted' WHERE booking_id = b1; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P2.02 installer updates their own PIR', n = 1, 'rows=' || n);
  PERFORM itest.ok('P2.03 installer creates a PIR for their own booking', format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b3, i1));
  PERFORM itest.eq('P2.04 installer sees another installer''s PIR: ' || CASE WHEN after THEN 'no (closed)' ELSE 'yes (open policy, before)' END,
    format('SELECT count(*)::text FROM public.inspection_reports WHERE booking_id = %L', b2), CASE WHEN after THEN '0' ELSE '1' END);
  UPDATE public.inspection_reports SET status = 'submitted' WHERE booking_id = b2; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P2.05 installer updates another installer''s PIR: ' || CASE WHEN after THEN 'no (closed)' ELSE 'yes (open policy, before)' END, n = CASE WHEN after THEN 0 ELSE 1 END, 'rows=' || n);
  IF after THEN
    PERFORM itest.err('P2.06 installer cannot create a PIR for another installer''s booking', format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b4, i1), 'row-level security');
    PERFORM itest.err('P2.07 installer cannot create a PIR in another installer''s name', format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b4, i2), 'row-level security');
  ELSE
    PERFORM itest.ok('P2.06 (before v147) an installer can create a PIR for another installer''s booking: the open policy that v147 replaces', format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b4, i1));
  END IF;

  -- ---- Staff (v137 grants / limits) must behave the same in both phases ------------------------------------------------------------
  PERFORM itest.as_user(s1, 's1@test.local', 'authenticated');
  PERFORM itest.res('P3.01 staff with the inspection_reports section can read PIRs', (SELECT count(*) FROM public.inspection_reports WHERE booking_id IN (b1, b2)) = 2);
  UPDATE public.inspection_reports SET status = 'submitted' WHERE booking_id = b1; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.02 ... and can update them', n = 1, 'rows=' || n);
  DELETE FROM public.inspection_reports WHERE booking_id = b1; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.03 ... but cannot delete them (v137 limit)', n = 0, 'rows=' || n);
  PERFORM itest.as_user(s3, 's3@test.local', 'authenticated');
  PERFORM itest.res('P3.04 staff with only the bookings section can read PIRs', (SELECT count(*) FROM public.inspection_reports WHERE booking_id IN (b1, b2)) = 2);
  UPDATE public.inspection_reports SET status = 'draft' WHERE booking_id = b1; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.05 ... but cannot update them', n = 0, 'rows=' || n);
  PERFORM itest.as_user(s2, 's2@test.local', 'authenticated');
  PERFORM itest.res('P3.06 staff without a relevant section cannot read PIRs', (SELECT count(*) FROM public.inspection_reports) = 0);

  -- ---- Anonymous ---------------------------------------------------------------------------------------------------------------------
  PERFORM itest.as_user(gen_random_uuid(), 'anon@test.local', 'anon');
  PERFORM itest.eq('P4.01 anon reads submitted PIRs: ' || CASE WHEN after THEN 'no (closed)' ELSE 'yes (open policy, before)' END,
    format('SELECT count(*)::text FROM public.inspection_reports WHERE booking_id IN (%L, %L)', b1, b2), CASE WHEN after THEN '0' ELSE '2' END);
  UPDATE public.inspection_reports SET status = 'draft' WHERE booking_id = b1; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P4.02 anon updates a PIR: ' || CASE WHEN after THEN 'no' ELSE 'yes (open policy, before)' END, n = CASE WHEN after THEN 0 ELSE 1 END, 'rows=' || n);
  IF after THEN
    PERFORM itest.err('P4.03 anon cannot create a PIR', format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b5, i1), 'row-level security');
    DELETE FROM public.inspection_reports WHERE booking_id = b1; GET DIAGNOSTICS n = ROW_COUNT;
    PERFORM itest.res('P4.04 anon cannot delete a PIR', n = 0, 'rows=' || n);
  END IF;
  PERFORM itest.su();
END
$t$;
