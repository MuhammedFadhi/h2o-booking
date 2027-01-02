-- v156: Create Product permission and the single product-creation RPC (public.create_product_with_stock).
-- Runs inside the rolled-back test transaction (helpers + fixtures first). Result lines: RESULT|PASS|FAIL|name|detail.
CREATE FUNCTION itest.cp(p_who text, p_name text, p_h2o boolean DEFAULT true, p_serial boolean DEFAULT true, p_price numeric DEFAULT NULL,
                         p_cat boolean DEFAULT false, p_manage boolean DEFAULT true, p_sku text DEFAULT NULL, p_kind text DEFAULT NULL,
                         p_auto boolean DEFAULT NULL, p_tracking text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.create_product_with_stock(p_h2o, p_name, NULL, NULL, NULL, true, p_serial, NULL, NULL, NULL, p_price, p_cat, p_manage, p_kind, p_sku, 'pcs', p_tracking, p_auto)
$$;
CREATE FUNCTION itest.as3(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(CASE p_who WHEN 'M' THEN itest.v('M')::uuid WHEN 'AP' THEN '00000000-0000-0000-0000-0000000000b1'::uuid
                                   WHEN 'AN' THEN '00000000-0000-0000-0000-0000000000b2'::uuid WHEN 'AO' THEN '00000000-0000-0000-0000-0000000000b3'::uuid END,
                        CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'AP' THEN 'adminp@test.local' WHEN 'AN' THEN 'adminn@test.local' WHEN 'AO' THEN 'admino@test.local' END);
END $$;

-- ---- setup (superuser) ---------------------------------------------------------------------------------
INSERT INTO public.admin_emails (email, name, permissions) VALUES
  ('adminp@test.local', 'Admin with create_product and the usual six', ARRAY['reports','team','settings','finance','integrations','create_product']),
  ('adminn@test.local', 'Admin with the usual five, no create_product', ARRAY['reports','team','settings','finance','integrations']),
  ('admino@test.local', 'Admin with ONLY create_product',             ARRAY['create_product']);
SELECT itest.kv('ledger0', (SELECT count(*) FROM inventory.ledger)::text);
SELECT itest.kv('bal0', (SELECT count(*) FROM inventory.balance)::text);
SELECT itest.kv('prod0', (SELECT count(*) FROM public.product_models)::text);
SELECT itest.kv('item0', (SELECT count(*) FROM inventory.item)::text);

-- =============================================================================
-- P1. the permission key
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.err('P1.01 an unknown permission key is still refused by the database',
    $$UPDATE public.admin_emails SET permissions = ARRAY['bogus'] WHERE email = 'adminn@test.local'$$, 'admin_emails_permissions_chk');
  PERFORM itest.ok('P1.02 create_product is an accepted key',
    $$UPDATE public.admin_emails SET permissions = permissions WHERE email = 'adminp@test.local'$$);
  PERFORM itest.as3('M');
  PERFORM itest.eq('P1.03 the Master Admin access list includes create_product', $$SELECT (public.my_admin_access() -> 'permissions')::text LIKE '%create_product%'$$, 'true');
  PERFORM itest.as3('AP');
  PERFORM itest.eq('P1.04 an admin granted it sees it in their own list', $$SELECT (public.my_admin_access() -> 'permissions')::text LIKE '%create_product%'$$, 'true');
  PERFORM itest.as3('AN');
  PERFORM itest.eq('P1.05 an admin without it does not', $$SELECT (public.my_admin_access() -> 'permissions')::text LIKE '%create_product%'$$, 'false');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- P2. Master Admin creates an H2O product together with its stock configuration
-- =============================================================================
DO $t$
DECLARE r jsonb; v_item record;
BEGIN
  PERFORM itest.as3('M');
  r := itest.cp('M', 'P2 Serial RO', true, true, 1500, true, true, 'P2-SKU-1');
  PERFORM itest.res('P2.01 creates the product and its item in one call', (r ->> 'product_id') IS NOT NULL AND (r ->> 'item_id') IS NOT NULL, r::text);
  PERFORM itest.su();
  SELECT i.* INTO v_item FROM inventory.item i WHERE i.id = (r ->> 'item_id')::uuid;
  PERFORM itest.res('P2.02 item is linked to the product, serial tracked, stock enabled, active',
    v_item.product_model_id = (r ->> 'product_id')::uuid AND v_item.tracking = 'serial' AND v_item.stock_enabled AND v_item.is_active AND v_item.kind = 'product', '');
  PERFORM itest.res('P2.03 automatic deduction defaults to ON for a serial product', v_item.auto_install_deduct, '');
  PERFORM itest.res('P2.04 price and catalogue visibility were saved for the Master Admin',
    (SELECT price_sar = 1500 AND is_catalogue FROM public.product_models WHERE id = (r ->> 'product_id')::uuid), '');
  PERFORM itest.res('P2.05 initial quantity is zero: no ledger, no balance row, no serial',
    (SELECT count(*) FROM inventory.ledger) = itest.v('ledger0')::int AND (SELECT count(*) FROM inventory.balance) = itest.v('bal0')::int
    AND NOT EXISTS (SELECT 1 FROM inventory.serial_unit WHERE item_id = v_item.id), '');
  PERFORM itest.as3('M');
  r := itest.cp('M', 'P2 Auto Off', true, true, NULL, false, true, 'P2-SKU-2', NULL, false);
  PERFORM itest.su();
  PERFORM itest.res('P2.06 the Master Admin can choose automatic deduction OFF at creation',
    NOT (SELECT auto_install_deduct FROM inventory.item WHERE id = (r ->> 'item_id')::uuid), '');
  PERFORM itest.as3('M');
  r := itest.cp('M', 'P2 Plain', true, false, NULL, false, true, 'P2-SKU-3', NULL, true);
  PERFORM itest.su();
  PERFORM itest.res('P2.07 a non-serial product: tracking none and automatic deduction forced off',
    (SELECT tracking = 'none' AND NOT auto_install_deduct FROM inventory.item WHERE id = (r ->> 'item_id')::uuid), '');
  PERFORM itest.as3('M');
  r := itest.cp('M', 'P2 No Stock', true, true, NULL, false, false, NULL);
  PERFORM itest.su();
  PERFORM itest.res('P2.08 "manage stock" off creates the product only', (r ->> 'item_id') IS NULL AND (r ->> 'product_id') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM inventory.item WHERE product_model_id = (r ->> 'product_id')::uuid), r::text);
END $t$;

-- =============================================================================
-- P3. an admin who was granted Create Product
-- =============================================================================
DO $t$
DECLARE r jsonb;
BEGIN
  PERFORM itest.as3('AP');
  r := itest.cp('AP', 'P3 By Admin', true, true, NULL, false, true, 'P3-SKU-1', NULL, false);
  PERFORM itest.res('P3.01 can create a product with its stock item', (r ->> 'product_id') IS NOT NULL AND (r ->> 'item_id') IS NOT NULL, r::text);
  PERFORM itest.su();
  PERFORM itest.res('P3.02 automatic deduction is the default (ON) for them: their "off" request is ignored',
    (SELECT auto_install_deduct FROM inventory.item WHERE id = (r ->> 'item_id')::uuid), '');
  PERFORM itest.as3('AP');
  PERFORM itest.err('P3.03 cannot set a price', $$SELECT itest.cp('AP', 'P3 Priced', true, true, 10, false, true, 'P3-SKU-2')$$, 'Only the Master Admin');
  PERFORM itest.err('P3.04 cannot publish to the customer catalogue', $$SELECT itest.cp('AP', 'P3 Catalogue', true, true, NULL, true, true, 'P3-SKU-3')$$, 'Only the Master Admin');
  PERFORM itest.err('P3.05 a direct table insert WITH a price is refused by row-level security',
    $$INSERT INTO public.product_models (model_name, price_sar) VALUES ('P3 Direct Priced', 5)$$, 'row-level security');
  PERFORM itest.err('P3.06 a direct table insert published to the catalogue is refused',
    $$INSERT INTO public.product_models (model_name, is_catalogue) VALUES ('P3 Direct Catalogue', true)$$, 'row-level security');
  PERFORM itest.ok('P3.07 a direct insert without price and not published is allowed for them',
    $$INSERT INTO public.product_models (model_name) VALUES ('P3 Direct Plain')$$);
  PERFORM itest.su();
END $t$;

-- ---- the permission grants creation only ------------------------------------------------------------
DO $t$
DECLARE n int;
BEGIN
  PERFORM itest.as3('AO');
  UPDATE public.product_models SET description = 'hacked' WHERE model_name = 'P2 Serial RO';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.08 create_product alone does not allow editing an existing product (0 rows changed)', n = 0, 'rows=' || n);
  UPDATE public.product_models SET price_sar = 1 WHERE model_name = 'P2 Serial RO';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.09 ... nor its price', n = 0, 'rows=' || n);
  DELETE FROM public.product_models WHERE model_name = 'P2 Plain';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.10 ... nor deleting it', n = 0, 'rows=' || n);
  PERFORM itest.err('P3.11 ... nor creating an inventory item by the old path (Master Admin only)',
    $$SELECT public.inv_save_item(NULL, 'consumable', 'P3-OLD', 'Old path', 'pcs', 'none', false, 'x')$$, 'permission');
  PERFORM itest.su();
END $t$;

-- ---- editing and deleting products is the Master Admin's alone, even for admins holding "settings" (gap closed in v156) ----------
DO $t$
DECLARE n int;
BEGIN
  PERFORM itest.as3('AP');   -- settings + create_product
  UPDATE public.product_models SET description = 'hacked by AP' WHERE model_name = 'P2 Serial RO';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.12 an admin with "settings" AND create_product cannot edit a product (0 rows changed)', n = 0, 'rows=' || n);
  DELETE FROM public.product_models WHERE model_name = 'P2 Plain';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.13 ... nor delete one', n = 0, 'rows=' || n);
  PERFORM itest.as3('AN');   -- settings only (the old way in)
  UPDATE public.product_models SET price_sar = 1 WHERE model_name = 'P2 Serial RO';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.14 an admin with only "settings" cannot edit or re-price a product any more (it used to pass by API)', n = 0, 'rows=' || n);
  DELETE FROM public.product_models WHERE model_name = 'P2 Plain';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.15 ... nor delete one', n = 0, 'rows=' || n);
  PERFORM itest.eq('P3.16 admins can still READ the product list', $$SELECT (count(*) > 0)::text FROM public.product_models$$, 'true');
  PERFORM itest.as3('M');
  UPDATE public.product_models SET description = 'edited by the Master Admin' WHERE model_name = 'P2 Serial RO';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.17 the Master Admin can still edit a product', n = 1, 'rows=' || n);
  INSERT INTO public.product_models (model_name) VALUES ('P3 Disposable');
  DELETE FROM public.product_models WHERE model_name = 'P3 Disposable';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM itest.res('P3.18 ... and delete one (an unused product)', n = 1, 'rows=' || n);
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- P4. everyone else is refused, on the server
-- =============================================================================
DO $t$
DECLARE n int;
BEGIN
  PERFORM itest.as3('AN');
  PERFORM itest.err('P4.01 an admin without the permission (even with the old "settings") is refused by the RPC',
    $$SELECT itest.cp('AN', 'P4 Denied', true, true, NULL, false, true, 'P4-SKU-1')$$, 'permission to create products');
  PERFORM itest.err('P4.02 ... and by a direct table insert (it used to pass with "settings")',
    $$INSERT INTO public.product_models (model_name) VALUES ('P4 Direct')$$, 'row-level security');
  PERFORM itest.err('P4.03 ... inventory-only items too', $$SELECT itest.cp('AN', 'P4 Consumable', false, false, NULL, false, true, 'P4-SKU-2', 'consumable')$$, 'permission to create products');
  PERFORM itest.as_user('00000000-0000-0000-0000-0000000000a5', 'p@test.local');
  PERFORM itest.err('P4.04 a signed-in user who is not an admin is refused', $$SELECT itest.cp('P', 'P4 Stranger', true, true, NULL, false, true, 'P4-SKU-3')$$, 'permission to create products');
  PERFORM itest.as_user('00000000-0000-0000-0000-0000000000a2', 's1@test.local');
  PERFORM itest.err('P4.05 a staff account is refused', $$SELECT itest.cp('S1', 'P4 Staff', true, true, NULL, false, true, 'P4-SKU-4')$$, 'permission to create products');
  PERFORM itest.as_user(NULL, NULL, 'anon');
  PERFORM itest.err('P4.06 an anonymous caller cannot execute it', $$SELECT itest.cp('X', 'P4 Anon', true, true, NULL, false, true, 'P4-SKU-5')$$, 'permission denied');
  PERFORM itest.err('P4.07 ... nor insert directly (refused by row-level security: anon has no insert policy)', $$INSERT INTO public.product_models (model_name) VALUES ('P4 Anon Direct')$$, 'row-level security');
  PERFORM itest.as_user('00000000-0000-0000-0000-0000000000a5', 'p@test.local');
  PERFORM itest.err('P4.08 the internal item function is not callable from the browser roles',
    $$SELECT inventory.api_create_item_with_product(NULL, NULL, NULL, 'consumable', 'X', 'X', 'pcs', 'none', false)$$, 'permission denied');
  PERFORM itest.su();
  PERFORM itest.res('P4.09 none of the refused attempts left anything behind',
    NOT EXISTS (SELECT 1 FROM public.product_models WHERE model_name LIKE 'P4 %') AND NOT EXISTS (SELECT 1 FROM inventory.item WHERE sku LIKE 'P4-%'), '');
END $t$;

-- =============================================================================
-- P5. duplicates and atomicity
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as3('M');
  PERFORM itest.err('P5.01 a duplicate product name is refused', $$SELECT itest.cp('M', 'P2 Serial RO', true, true, NULL, false, true, 'P5-SKU-1')$$, 'already exists');
  PERFORM itest.err('P5.02 a duplicate SKU is refused', $$SELECT itest.cp('M', 'P5 New Name', true, true, NULL, false, true, 'p2-sku-1')$$, 'SKU is already used');
  PERFORM itest.su();
  PERFORM itest.res('P5.03 the failed attempt left no half-created product (all or nothing)', NOT EXISTS (SELECT 1 FROM public.product_models WHERE model_name = 'P5 New Name'), '');
  PERFORM itest.as3('M');
  PERFORM itest.err('P5.04 a SKU is required when managing stock', $$SELECT itest.cp('M', 'P5 No Sku', true, true, NULL, false, true, '')$$, 'Enter a SKU');
  PERFORM itest.err('P5.05 a name is required', $$SELECT itest.cp('M', '   ', true, true, NULL, false, true, 'P5-SKU-9')$$, 'product name');
  PERFORM itest.err('P5.06 a negative price is refused', $$SELECT itest.cp('M', 'P5 Neg', true, true, -1, false, true, 'P5-SKU-8')$$, 'valid price');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- P6. inventory-only items and consumables
-- =============================================================================
DO $t$
DECLARE r jsonb; v record;
BEGIN
  PERFORM itest.as3('AP');
  r := itest.cp('AP', 'P6 Gasket', false, false, NULL, false, true, 'P6-SKU-1', 'spare_part', NULL, 'serial');
  PERFORM itest.su();
  SELECT * INTO v FROM inventory.item WHERE id = (r ->> 'item_id')::uuid;
  PERFORM itest.res('P6.01 an admin with the permission can create an inventory-only spare part (no customer product)',
    v.id IS NOT NULL AND v.product_model_id IS NULL AND v.kind = 'spare_part' AND v.tracking = 'serial' AND NOT v.auto_install_deduct AND (r ->> 'product_id') IS NULL, r::text);
  PERFORM itest.res('P6.02 no customer product row was created for it', NOT EXISTS (SELECT 1 FROM public.product_models WHERE model_name = 'P6 Gasket'), '');
  PERFORM itest.as3('M');
  r := itest.cp('M', 'P6 Cartridge', false, false, NULL, false, true, 'P6-SKU-2', 'consumable');
  PERFORM itest.su();
  PERFORM itest.res('P6.03 a consumable defaults to tracking none', (SELECT tracking FROM inventory.item WHERE id = (r ->> 'item_id')::uuid) = 'none', '');
  PERFORM itest.as3('M');
  PERFORM itest.err('P6.04 the kind must be spare part, filter or consumable', $$SELECT itest.cp('M', 'P6 Bad', false, false, NULL, false, true, 'P6-SKU-3', 'product')$$, 'spare part, filter or consumable');
  PERFORM itest.err('P6.05 an inventory-only item needs a SKU', $$SELECT itest.cp('M', 'P6 NoSku', false, false, NULL, false, true, '', 'filter')$$, 'Enter a SKU');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- P7. bookkeeping: nothing existing was touched, stock is still zero
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.res('P7.01 only the intended product rows were added (P2: 4, P3: 2 incl. the direct one)',
    (SELECT count(*) FROM public.product_models) = itest.v('prod0')::int + 6, 'now ' || (SELECT count(*) FROM public.product_models) || ' was ' || itest.v('prod0'));
  PERFORM itest.res('P7.02 ledger and balances are exactly as before', (SELECT count(*) FROM inventory.ledger) = itest.v('ledger0')::int AND (SELECT count(*) FROM inventory.balance) = itest.v('bal0')::int, '');
  PERFORM itest.res('P7.03 every created item is in the audit log with who created it',
    (SELECT count(*) FROM inventory.audit_log WHERE table_name = 'item' AND action = 'insert' AND reason = 'Created together with the product') = (SELECT count(*) FROM inventory.item) - itest.v('item0')::int, '');
END $t$;
