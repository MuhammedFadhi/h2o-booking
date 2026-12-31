-- Shared test helpers (schema itest lives inside the test transaction and is rolled back).
BEGIN;
CREATE SCHEMA itest;
GRANT USAGE ON SCHEMA itest TO PUBLIC;

CREATE FUNCTION itest.res(p_name text, p_ok boolean, p_detail text DEFAULT '') RETURNS void LANGUAGE plpgsql AS $$
BEGIN RAISE NOTICE 'RESULT|%|%|%', CASE WHEN p_ok THEN 'PASS' ELSE 'FAIL' END, p_name, replace(coalesce(p_detail, ''), E'\n', ' '); END $$;

-- The statement must fail, and the message or the hint code must contain p_pat.
CREATE FUNCTION itest.err(p_name text, p_sql text, p_pat text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE m text; h text;
BEGIN
  BEGIN
    EXECUTE p_sql;
    PERFORM itest.res(p_name, false, 'no error was raised');
    RETURN;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
    m := SQLERRM;
  END;
  PERFORM itest.res(p_name, m ILIKE '%' || p_pat || '%' OR coalesce(h, '') ILIKE '%' || p_pat || '%',
                    'expected "' || p_pat || '", got: ' || m || ' / hint=' || coalesce(h, ''));
END $$;

CREATE FUNCTION itest.ok(p_name text, p_sql text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN PERFORM itest.res(p_name, false, 'unexpected error: ' || SQLERRM); RETURN; END;
  PERFORM itest.res(p_name, true);
END $$;

CREATE FUNCTION itest.eq(p_name text, p_sql text, p_expected text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  BEGIN EXECUTE p_sql INTO v;
  EXCEPTION WHEN OTHERS THEN PERFORM itest.res(p_name, false, 'unexpected error: ' || SQLERRM); RETURN; END;
  PERFORM itest.res(p_name, v IS NOT DISTINCT FROM p_expected, 'expected ' || coalesce(p_expected, 'NULL') || ', got ' || coalesce(v, 'NULL'));
END $$;

-- who is calling (simulates a PostgREST request: the role plus the verified JWT claims)
CREATE FUNCTION itest.as_user(p_uid uuid, p_email text, p_role text DEFAULT 'authenticated') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RESET ROLE;
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'email', p_email, 'role', p_role, 'iat', extract(epoch FROM now())::bigint)::text, true);
  EXECUTE 'SET LOCAL ROLE ' || quote_ident(p_role);
END $$;
CREATE FUNCTION itest.su() RETURNS void LANGUAGE plpgsql AS $$
BEGIN RESET ROLE; PERFORM set_config('request.jwt.claims', '', true); END $$;
CREATE FUNCTION itest.own() RETURNS void LANGUAGE plpgsql AS $$
BEGIN RESET ROLE; PERFORM set_config('request.jwt.claims', '', true); SET LOCAL ROLE inventory_owner; END $$;
CREATE FUNCTION itest.kv(p_k text, p_v text) RETURNS text LANGUAGE sql AS $$ SELECT set_config('itest.' || p_k, p_v, true) $$;
CREATE FUNCTION itest.v(p_k text) RETURNS text LANGUAGE sql AS $$ SELECT current_setting('itest.' || p_k) $$;

-- document helpers (run them as inventory_owner, like the future workflow functions will)
CREATE FUNCTION itest.mkdoc(p_key text, p_type text, p_creator uuid, p_from integer, p_to integer,
                            p_issue text DEFAULT NULL, p_source text DEFAULT 'manual', p_ref uuid DEFAULT NULL) RETURNS uuid LANGUAGE sql AS $$
  SELECT (inventory.find_or_create_document(p_key, 'h:' || p_key, p_type, p_creator, p_from, p_to, p_issue, p_source, NULL, NULL, p_ref, NULL, NULL, NULL) ->> 'id')::uuid
$$;
CREATE FUNCTION itest.addline(p_doc uuid, p_no integer, p_item uuid, p_qty numeric) RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO inventory.document_line (document_id, line_no, item_id, unit, qty_requested)
  SELECT p_doc, p_no, i.id, i.unit, p_qty FROM inventory.item i WHERE i.id = p_item RETURNING id
$$;
CREATE FUNCTION itest.submit(p_doc uuid, p_by uuid) RETURNS void LANGUAGE sql AS $$
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_by, submitted_at = now() WHERE id = p_doc
$$;
CREATE FUNCTION itest.approve(p_doc uuid, p_by uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- v153: a direct insert needs the Master Admin actor context (the approval guard refuses everything else)
  PERFORM inventory.set_actor(p_by, 'master@test.local', 'test fixture');
  INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (p_doc, 'approved', p_by);
  UPDATE inventory.document SET status = 'approved' WHERE id = p_doc;
END $$;
-- transfer-sourced documents (dispatch / receipt) are approved by the transfer itself, not by a person
CREATE FUNCTION itest.auto_approve(p_doc uuid, p_by uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_by, submitted_at = now() WHERE id = p_doc;
  UPDATE inventory.document SET status = 'approved' WHERE id = p_doc;
END $$;
CREATE FUNCTION itest.entry(p_line uuid, p_item uuid, p_wh integer, p_bucket text, p_transfer uuid, p_serial uuid, p_qty numeric, p_reverses bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('line_id', p_line, 'item_id', p_item, 'warehouse_id', p_wh, 'bucket', p_bucket,
                            'transfer_id', p_transfer, 'serial_id', p_serial, 'qty', p_qty, 'reverses_id', p_reverses)
$$;
CREATE FUNCTION itest.balance(p_item uuid, p_wh integer, p_bucket text DEFAULT 'available') RETURNS numeric LANGUAGE sql AS $$
  SELECT coalesce(sum(on_hand), 0) FROM inventory.balance WHERE item_id = p_item AND warehouse_id = p_wh AND bucket = p_bucket
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA itest TO PUBLIC;

