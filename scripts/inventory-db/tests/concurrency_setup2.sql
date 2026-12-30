-- Committed fixtures for the API-level concurrency test (isolated test database only). Runs as the cluster superuser,
-- like the Supabase "postgres" role that owns the public wrappers; everything below goes through inventory.api_*.
--   warehouses  ZZ-CONC-A-<tag> (from concurrency_setup.sql) and ZZ-CONC-B-<tag>   (@@TAG@@ = per-run suffix added by run-tests.ps1)
--   items       CONC-3-<tag> (plain), CONC-4-<tag> (serial-tracked)
--   stock in A  CONC-3 x 10 and serials CS1-<tag>, CS2-<tag> (one approved + posted GRN)
--   ST1         A -> B: CONC-3 x 4 and CONC-4 x 2, approved, NOT dispatched (workers dispatch it concurrently)
--   ST2         A -> B: CONC-3 x 3, approved and dispatched here (workers race to receive it with different receipt keys)
--   GRN-DUP     approved GRN of CONC-3 x 7 into A, NOT posted (workers post it concurrently)
-- Two "masters" (different people) so that creator/submitter and approver are never the same person.
INSERT INTO public.owner_emails (email, name) VALUES ('conc-m1@test.local', 'Conc One'), ('conc-m2@test.local', 'Conc Two') ON CONFLICT DO NOTHING;
INSERT INTO public.warehouses (name) VALUES ('ZZ-CONC-B-@@TAG@@') ON CONFLICT (name) DO NOTHING;
SET LOCAL ROLE inventory_owner;
UPDATE public.warehouses SET stock_enabled = true, code = 'ZZ-CONC-B-@@TAG@@' WHERE name = 'ZZ-CONC-B-@@TAG@@' AND NOT stock_enabled;
UPDATE inventory.setting SET state = 'on';
INSERT INTO inventory.item (kind, sku, name, created_by) VALUES ('consumable', 'CONC-3-@@TAG@@', 'Concurrency item 3', '00000000-0000-0000-0000-00000000c010') ON CONFLICT DO NOTHING;
INSERT INTO inventory.item (kind, sku, name, tracking, created_by) VALUES ('consumable', 'CONC-4-@@TAG@@', 'Concurrency serial item 4', 'serial', '00000000-0000-0000-0000-00000000c010') ON CONFLICT DO NOTHING;
RESET ROLE;

DO $setup$
DECLARE
  m1 uuid := '00000000-0000-0000-0000-00000000c010'; e1 text := 'conc-m1@test.local';
  m2 uuid := '00000000-0000-0000-0000-00000000c011'; e2 text := 'conc-m2@test.local';
  wa integer; wb integer; i3 uuid; i4 uuid; r jsonb; d uuid; st1 uuid; st2 uuid; grn uuid;
BEGIN
  SELECT id INTO wa FROM public.warehouses WHERE name = 'ZZ-CONC-A-@@TAG@@';
  SELECT id INTO wb FROM public.warehouses WHERE name = 'ZZ-CONC-B-@@TAG@@';
  INSERT INTO inventory.warehouse_route (from_warehouse_id, to_warehouse_id, enabled, reason, created_by, updated_by)
    VALUES (wa, wb, true, 'concurrency test connection', m1, m1) ON CONFLICT (from_warehouse_id, to_warehouse_id) DO NOTHING;
  SELECT id INTO i3 FROM inventory.item WHERE sku = 'CONC-3-@@TAG@@';
  SELECT id INTO i4 FROM inventory.item WHERE sku = 'CONC-4-@@TAG@@';

  -- opening stock in A
  r := inventory.api_doc_save(m1, e1, 'conc2-open-@@TAG@@', NULL, 'GRN', jsonb_build_object('to_warehouse_id', wa),
         jsonb_build_array(jsonb_build_object('item_id', i3, 'qty', 10), jsonb_build_object('item_id', i4, 'qty', 1, 'serial_no', 'CS1-@@TAG@@'),
                           jsonb_build_object('item_id', i4, 'qty', 1, 'serial_no', 'CS2-@@TAG@@')));
  d := (r ->> 'id')::uuid;
  PERFORM inventory.api_doc_submit(m1, e1, d);
  PERFORM inventory.api_doc_decide(m2, e2, d, 'approved', NULL, NULL);
  PERFORM inventory.api_doc_post(m1, e1, d, NULL);

  -- ST1 (to be dispatched concurrently) and ST2 (dispatched now, to be received concurrently)
  r := inventory.api_doc_save(m1, e1, 'conc2-st1-@@TAG@@', NULL, 'ST', jsonb_build_object('from_warehouse_id', wa, 'to_warehouse_id', wb),
         jsonb_build_array(jsonb_build_object('item_id', i3, 'qty', 4), jsonb_build_object('item_id', i4, 'qty', 2)));
  st1 := (r ->> 'id')::uuid;
  PERFORM inventory.api_doc_submit(m1, e1, st1);
  PERFORM inventory.api_doc_decide(m2, e2, st1, 'approved', NULL, NULL);

  r := inventory.api_doc_save(m1, e1, 'conc2-st2-@@TAG@@', NULL, 'ST', jsonb_build_object('from_warehouse_id', wa, 'to_warehouse_id', wb),
         jsonb_build_array(jsonb_build_object('item_id', i3, 'qty', 3)));
  st2 := (r ->> 'id')::uuid;
  PERFORM inventory.api_doc_submit(m1, e1, st2);
  PERFORM inventory.api_doc_decide(m2, e2, st2, 'approved', NULL, NULL);
  PERFORM inventory.api_transfer_dispatch(m1, e1, st2, '{}'::jsonb);

  -- an approved GRN that the workers will post
  r := inventory.api_doc_save(m1, e1, 'conc2-grn-@@TAG@@', NULL, 'GRN', jsonb_build_object('to_warehouse_id', wa),
         jsonb_build_array(jsonb_build_object('item_id', i3, 'qty', 7)));
  grn := (r ->> 'id')::uuid;
  PERFORM inventory.api_doc_submit(m1, e1, grn);
  PERFORM inventory.api_doc_decide(m2, e2, grn, 'approved', NULL, NULL);

  RAISE NOTICE 'IDS|st1=%|st2=%|grn=%', st1, st2, grn;
END
$setup$;
