-- Committed fixtures for the concurrency test (isolated test database only). @@TAG@@ is replaced by run-tests.ps1 with a
-- per-run suffix, so the test can be repeated on the same database (the ledger is append-only, so earlier rows stay).
-- Creates: one stock warehouse "ZZ-CONC-A-<tag>", item CONC-1-<tag> with 10 units and eight approved GINs of
-- 3 units each; item CONC-2-<tag> with 5 units and one approved GIN of 2 units.
-- The module is switched on here and switched off again by run-tests.ps1.
INSERT INTO public.warehouses (name) VALUES ('ZZ-CONC-A-@@TAG@@') ON CONFLICT (name) DO NOTHING;
INSERT INTO public.owner_emails (email, name) VALUES ('conc-m3@test.local', 'Conc Three') ON CONFLICT DO NOTHING;   -- v153: approvals need a Master Admin
SET LOCAL ROLE inventory_owner;
UPDATE public.warehouses SET stock_enabled = true, code = 'ZZ-CONC-A-@@TAG@@' WHERE name = 'ZZ-CONC-A-@@TAG@@' AND NOT stock_enabled;
UPDATE inventory.setting SET state = 'on';

DO $setup$
DECLARE
  c1 uuid := '00000000-0000-0000-0000-00000000c001';   -- creator
  c2 uuid := '00000000-0000-0000-0000-00000000c002';   -- submitter
  c3 uuid := '00000000-0000-0000-0000-00000000c003';   -- approver / poster
  wa integer; i1 uuid; i2 uuid; d uuid; l uuid; k integer;
BEGIN
  SELECT id INTO wa FROM public.warehouses WHERE name = 'ZZ-CONC-A-@@TAG@@';
  INSERT INTO inventory.item (kind, sku, name, created_by) VALUES ('consumable', 'CONC-1-@@TAG@@', 'Concurrency item 1', c1) RETURNING id INTO i1;
  INSERT INTO inventory.item (kind, sku, name, created_by) VALUES ('consumable', 'CONC-2-@@TAG@@', 'Concurrency item 2', c1) RETURNING id INTO i2;

  -- receipts (10 and 5 units)
  FOR k IN 1..2 LOOP
    d := (inventory.find_or_create_document('conc-grn-' || k || '-@@TAG@@', 'h', 'GRN', c1, NULL, wa, NULL, 'manual', NULL, NULL, NULL, NULL, NULL, NULL) ->> 'id')::uuid;
    INSERT INTO inventory.document_line (document_id, line_no, item_id, unit, qty_requested)
      VALUES (d, 1, CASE k WHEN 1 THEN i1 ELSE i2 END, 'pcs', CASE k WHEN 1 THEN 10 ELSE 5 END) RETURNING id INTO l;
    UPDATE inventory.document SET status = 'submitted', submitted_by = c2, submitted_at = now() WHERE id = d;
    PERFORM inventory.set_actor(c3, 'conc-m3@test.local', 'fixture');   -- v153: the approval guard needs the Master Admin actor context
    INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (d, 'approved', c3);
    UPDATE inventory.document SET status = 'approved' WHERE id = d;
    PERFORM inventory.post_document(d, c3, inventory.today(), jsonb_build_array(jsonb_build_object(
      'line_id', l, 'item_id', CASE k WHEN 1 THEN i1 ELSE i2 END, 'warehouse_id', wa, 'bucket', 'available', 'transfer_id', NULL,
      'serial_id', NULL, 'qty', CASE k WHEN 1 THEN 10 ELSE 5 END, 'reverses_id', NULL)));
  END LOOP;

  -- eight competing issues of 3 (only three can succeed against 10) + one document that will be posted 8 times
  FOR k IN 1..9 LOOP
    d := (inventory.find_or_create_document(CASE WHEN k <= 8 THEN 'conc-gin-' || k || '-@@TAG@@' ELSE 'conc-dup-@@TAG@@' END, 'h', 'GIN', c1, wa, NULL, 'external',
                                            'manual', NULL, NULL, NULL, NULL, NULL, NULL) ->> 'id')::uuid;
    INSERT INTO inventory.document_line (document_id, line_no, item_id, unit, qty_requested)
      VALUES (d, 1, CASE WHEN k <= 8 THEN i1 ELSE i2 END, 'pcs', CASE WHEN k <= 8 THEN 3 ELSE 2 END);
    UPDATE inventory.document SET status = 'submitted', submitted_by = c2, submitted_at = now() WHERE id = d;
    PERFORM inventory.set_actor(c3, 'conc-m3@test.local', 'fixture');   -- v153: the approval guard needs the Master Admin actor context
    INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (d, 'approved', c3);
    UPDATE inventory.document SET status = 'approved' WHERE id = d;
  END LOOP;
END
$setup$;
