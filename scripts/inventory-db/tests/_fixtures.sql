-- =============================================================================
-- Fixtures (as the superuser of the test cluster; Supabase's equivalent is the dashboard)
-- =============================================================================
INSERT INTO public.owner_emails (email, name)  VALUES ('master@test.local', 'Test Master'), ('master2@test.local', 'Test Master Two');
INSERT INTO public.admin_emails (email, name)  VALUES ('admin@test.local', 'Test Admin');
INSERT INTO public.staff (user_id, name, email) VALUES
  ('00000000-0000-0000-0000-0000000000a2', 'Staff One',   's1@test.local'),
  ('00000000-0000-0000-0000-0000000000a3', 'Staff Two',   's2@test.local'),
  ('00000000-0000-0000-0000-0000000000a4', 'Staff Three', 's3@test.local');
-- a5 = signed-in user with NO staff row and no admin rights
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'master@test.local'), ('00000000-0000-0000-0000-0000000000a2', 's1@test.local'),
  ('00000000-0000-0000-0000-0000000000a3', 's2@test.local'),     ('00000000-0000-0000-0000-0000000000a4', 's3@test.local'),
  ('00000000-0000-0000-0000-0000000000a5', 'p@test.local'),      ('00000000-0000-0000-0000-0000000000a6', 'admin@test.local'), ('00000000-0000-0000-0000-0000000000a7', 'master2@test.local');
SELECT itest.kv('M',  '00000000-0000-0000-0000-0000000000a1');
SELECT itest.kv('S1', '00000000-0000-0000-0000-0000000000a2');
SELECT itest.kv('S2', '00000000-0000-0000-0000-0000000000a3');
SELECT itest.kv('S3', '00000000-0000-0000-0000-0000000000a4');
SELECT itest.kv('P',  '00000000-0000-0000-0000-0000000000a5');
SELECT itest.kv('A',  '00000000-0000-0000-0000-0000000000a6');
SELECT itest.kv('M2', '00000000-0000-0000-0000-0000000000a7');
SELECT itest.kv('model', (SELECT id::text FROM public.product_models ORDER BY id LIMIT 1));
-- rows left behind by the committed concurrency fixtures (the ledger is append-only, so they cannot be removed)
SELECT itest.kv('ledger_base', (SELECT count(*) FROM inventory.ledger)::text);


-- transfer connections: every ordered pair among the 8 original warehouses is connected for the generic suites
-- (the connection rules themselves are tested in route_perm_tests.sql, which switches pairs off again)
INSERT INTO inventory.warehouse_route (from_warehouse_id, to_warehouse_id, enabled, reason, created_by)
SELECT a.id, b.id, true, 'test fixture', '00000000-0000-0000-0000-0000000000a1'
  FROM public.warehouses a CROSS JOIN public.warehouses b WHERE a.id <> b.id AND a.id <= 8 AND b.id <= 8;
SELECT itest.kv('xin_base', (SELECT count(*) FROM inventory.document WHERE posting_key LIKE 'xfer-in:%')::text);
SELECT itest.kv('st_posted_base', (SELECT count(*) FROM inventory.document WHERE doc_type = 'ST' AND status = 'posted')::text);
