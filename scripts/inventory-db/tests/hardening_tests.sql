-- v147 booking security hardening tests (written for rev 2, extended through rev 5). 30 checks.
-- Run with run-hardening-tests.ps1 against an isolated database (scratch, clean or devlike). It applies v147 inside the
-- test transaction when it is not applied yet, and rolls everything back. If v147 is not present it reports one FAIL and stops.
-- Composed like the other suites: _helpers.sql + _fixtures.sql + this file + ROLLBACK.
CREATE FUNCTION itest.hx(p_uid uuid, p_email text, p_role text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN PERFORM itest.as_user(p_uid, p_email, p_role); END $$;

DO $t$
DECLARE
  v_present boolean;
  i1 uuid := '00000000-0000-0000-0000-0000000000c1'; i2 uuid := '00000000-0000-0000-0000-0000000000c2';
  b_new uuid; b_old uuid; b_assigned uuid; b_other uuid; b_cust uuid; n int;
BEGIN
  PERFORM itest.su();
  SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_bookings_installer_column_guard' AND NOT tgisinternal)
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'booking_items' AND roles && ARRAY['anon']::name[])
    INTO v_present;
  PERFORM itest.res('H0.01 v147 rev 3 state are present (otherwise this suite is meaningless)', v_present);
  IF NOT v_present THEN RETURN; END IF;

  INSERT INTO auth.users (id, email) VALUES (i1, 'hinst1@test.local'), (i2, 'hinst2@test.local');
  INSERT INTO public.installers (id, name, email, is_active) VALUES (i1, 'H Installer One', 'hinst1@test.local', true), (i2, 'H Installer Two', 'hinst2@test.local', true);

  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, product_model, product_qty)
    VALUES ('H New', '0500000001', current_date, 9, 'upcoming', 'X', 1) RETURNING id INTO b_new;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, product_model, product_qty, created_at)
    VALUES ('H Old', '0500000002', current_date, 10, 'upcoming', 'X', 1, now() - interval '2 hours') RETURNING id INTO b_old;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, installer_id, product_model, product_qty)
    VALUES ('H Assigned', '0500000003', current_date, 11, 'upcoming', i1, 'X', 1) RETURNING id INTO b_assigned;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, installer_id, product_model, product_qty, order_total)
    VALUES ('H Other installer', '0500000004', current_date, 12, 'upcoming', i2, 'X', 1, 500) RETURNING id INTO b_other;
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, status, product_model, product_qty)
    VALUES ('H Customer', '0500000005', current_date, 13, 'upcoming', 'X', 1) RETURNING id INTO b_cust;
  PERFORM itest.kv('hb_new', b_new::text); PERFORM itest.kv('hb_old', b_old::text); PERFORM itest.kv('hb_asg', b_assigned::text);
  PERFORM itest.kv('hb_oth', b_other::text); PERFORM itest.kv('hb_cust', b_cust::text);
  PERFORM itest.kv('hi1', i1::text); PERFORM itest.kv('hi2', i2::text);

  -- ---- step 1: the broad UPDATE policy is gone --------------------------------------------
  PERFORM itest.res('H1.01 no policy named "bookings update all" remains',
    NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'bookings' AND policyname = 'bookings update all'));
  PERFORM itest.hx(gen_random_uuid(), 'nobody@test.local', 'anon');
  UPDATE public.bookings SET status = 'cancelled' WHERE id = b_new; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('H1.02 anon cannot update any booking (0 rows)', n = 0, 'rows=' || n);
  PERFORM itest.hx(gen_random_uuid(), 'random@test.local', 'authenticated');
  UPDATE public.bookings SET order_total = 1 WHERE id = b_new; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('H1.03 an unrelated signed-in user cannot update any booking (0 rows)', n = 0, 'rows=' || n);

  -- ---- step 2: installer column guard -------------------------------------------------------------
  PERFORM itest.hx(i1, 'hinst1@test.local', 'authenticated');
  PERFORM itest.err('H2.01 installer cannot change the price of their own booking',
    format($q$UPDATE public.bookings SET order_total = 1 WHERE id = %L$q$, b_assigned), 'installers may not change');
  PERFORM itest.err('H2.02 installer cannot change booking_type', format($q$UPDATE public.bookings SET booking_type = 'repair' WHERE id = %L$q$, b_assigned), 'installers may not change');
  PERFORM itest.err('H2.03 installer cannot change extra_services', format($q$UPDATE public.bookings SET extra_services = ARRAY['x'] WHERE id = %L$q$, b_assigned), 'installers may not change');
  PERFORM itest.err('H2.04 installer cannot change customer fields', format($q$UPDATE public.bookings SET customer_name = 'x' WHERE id = %L$q$, b_assigned), 'installers may not change');
  PERFORM itest.err('H2.05 installer cannot set a status other than installed / in_progress', format($q$UPDATE public.bookings SET status = 'completed' WHERE id = %L$q$, b_assigned), 'only move a booking');
  PERFORM itest.ok('H2.06 installer can submit the PIR columns (status installed, proof, location, installed_at)',
    format($q$UPDATE public.bookings SET status = 'installed', proof_photo_url = 'p', completed_by = 'installer', installed_at = now(), latitude = 1, longitude = 2, location_updated_by = 'installer', location_updated_at = now() WHERE id = %L$q$, b_assigned));
  UPDATE public.bookings SET order_total = 1 WHERE id = b_other; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('H2.07 installer cannot touch another installer''s booking (0 rows)', n = 0, 'rows=' || n);
  PERFORM itest.ok('H2.08 installer can claim an unassigned booking for themselves', format($q$UPDATE public.bookings SET installer_id = %L WHERE id = %L$q$, i1, b_cust));
  PERFORM itest.hx(i2, 'hinst2@test.local', 'authenticated');
  -- The installer policies (USING installer_id = auth.uid()) hide another installer's booking, so this is refused as 0 rows rather
  -- than as an error (same as H2.07). The assertion is the OUTCOME: nothing changed and the booking still belongs to i1.
  UPDATE public.bookings SET installer_id = i2 WHERE id = b_assigned; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.su();
  PERFORM itest.res('H2.09 installer cannot re-assign a booking to themselves from another installer (0 rows, still the original installer)',
    n = 0 AND (SELECT installer_id FROM public.bookings WHERE id = b_assigned) = i1, 'rows=' || n);
  PERFORM itest.hx(i2, 'hinst2@test.local', 'authenticated');

  -- ---- step 3: booking_items ----------------------------------------------------------------------
  PERFORM itest.hx(gen_random_uuid(), 'anon@test.local', 'anon');
  PERFORM itest.err('H3.01 anon can no longer insert booking items (not even for a brand-new booking)',
    format($q$INSERT INTO public.booking_items (booking_id, product_model, qty, unit_price, is_serialized) VALUES (%L,'RO A',1,100,true)$q$, b_new), 'row-level security');
  PERFORM itest.err('H3.02 ... nor for an old booking', format($q$INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (%L,'RO C',1)$q$, b_old), 'row-level security');
  PERFORM itest.err('H3.03 ... nor an assigned booking', format($q$INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (%L,'RO A',1)$q$, b_assigned), 'row-level security');
  PERFORM itest.err('H3.04 ... nor with a huge quantity', format($q$INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (%L,'RO A',5000)$q$, b_cust), 'row-level security');
  SELECT count(*) INTO n FROM public.booking_items;
  PERFORM itest.res('H3.08 anon reads no booking items (0 rows)', n = 0, 'rows=' || n);
  PERFORM itest.su();
  INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (b_new, 'RO A', 1);   -- a real row that the callers below must not see or change
  PERFORM itest.hx(gen_random_uuid(), 'random@test.local', 'authenticated');
  SELECT count(*) INTO n FROM public.booking_items;
  PERFORM itest.res('H3.09 an unrelated signed-in user sees no booking items', n = 0, 'rows=' || n);
  PERFORM itest.err('H3.10 an unrelated signed-in user cannot insert items',
    format($q$INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (%L,'RO A',1)$q$, b_cust), 'row-level security');
  UPDATE public.booking_items SET qty = 9 WHERE booking_id = b_new; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('H3.11 an unrelated signed-in user cannot change items (0 rows)', n = 0, 'rows=' || n);
  DELETE FROM public.booking_items WHERE booking_id = b_new; GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('H3.12 an unrelated signed-in user cannot delete items (0 rows)', n = 0, 'rows=' || n);
  PERFORM itest.hx(i1, 'hinst1@test.local', 'authenticated');
  PERFORM itest.res('H3.13 an installer can read the items of an unassigned upcoming booking (the available pool the portal lists)',
    (SELECT count(*) FROM public.booking_items WHERE booking_id = b_new) >= 1, 'b_new is in the pool');
  PERFORM itest.su();
  INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (b_other, 'RO Other', 1);
  PERFORM itest.hx(i1, 'hinst1@test.local', 'authenticated');
  PERFORM itest.res('H3.13b ... but not the items of a booking assigned to another installer', (SELECT count(*) FROM public.booking_items WHERE booking_id = b_other) = 0);
  PERFORM itest.su();
  INSERT INTO public.booking_items (booking_id, product_model, qty) VALUES (b_assigned, 'RO Z', 1);
  PERFORM itest.hx(i1, 'hinst1@test.local', 'authenticated');
  PERFORM itest.res('H3.14 ... and can read the items of their own booking', (SELECT count(*) FROM public.booking_items WHERE booking_id = b_assigned) = 1);

  -- ---- step 4: inspection reports -----------------------------------------------------------------
  PERFORM itest.res('H4.01 no policy named "inspection_reports open" remains',
    NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'inspection_reports' AND policyname = 'inspection_reports open'));
  PERFORM itest.hx(gen_random_uuid(), 'anon@test.local', 'anon');
  PERFORM itest.err('H4.02 anon cannot create a PIR',
    format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','submitted')$q$, b_new, i1), 'row-level security');
  PERFORM itest.hx(i1, 'hinst1@test.local', 'authenticated');
  PERFORM itest.ok('H4.03 an installer can still create a draft PIR for their own booking',
    format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b_assigned, i1));
  PERFORM itest.err('H4.04 an installer cannot create a PIR for another installer''s booking',
    format($q$INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status) VALUES (%L,%L,'installation','draft')$q$, b_other, i1), 'row-level security');
  -- customers read their own reports through /api/customer-self (service role): the anon key must see none, whatever policies the database had
  PERFORM itest.su();
  UPDATE public.inspection_reports SET status = 'submitted', submitted_at = now() WHERE booking_id = b_assigned;
  PERFORM itest.hx(gen_random_uuid(), 'anon@test.local', 'anon');
  SELECT count(*) INTO n FROM public.inspection_reports;
  PERFORM itest.res('H4.05 anon reads no inspection reports, even a submitted one (0 rows)', n = 0, 'rows=' || n);
  PERFORM itest.su();
  PERFORM itest.res('H4.06 no policy on inspection_reports applies to anon or PUBLIC (reports_anon_read is dropped)',
    NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'inspection_reports' AND (roles::text[] && ARRAY['anon','public'])));

  -- ---- Inventory safety net stays intact -----------------------------------------------------
  PERFORM itest.su();
  PERFORM itest.res('H5.01 the automatic installation switch is still closed after hardening',
    NOT inventory.install_enabled(), 'install_enabled() must stay false until a Master Admin records the verification');
END
$t$;
