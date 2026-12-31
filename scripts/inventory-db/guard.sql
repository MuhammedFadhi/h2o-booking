-- ISOLATION GUARD. Run as the first statement of EVERY inventory test-database
-- operation (psql -f guard.sql -f <real file>). If the session is not on the
-- dedicated local test cluster it raises and psql (ON_ERROR_STOP) aborts before
-- the real file runs. Nothing here depends on a password.
--
-- Checks: host, port, database name and the cluster's real data directory.
DO $guard$
DECLARE
  v_dir text := replace(current_setting('data_directory'), '\', '/');
BEGIN
  IF host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1' THEN
    RAISE EXCEPTION 'ISOLATION GUARD: server address is %, expected 127.0.0.1', host(inet_server_addr());
  END IF;
  IF current_setting('port') <> '54329' THEN
    RAISE EXCEPTION 'ISOLATION GUARD: port is %, expected 54329', current_setting('port');
  END IF;
  IF current_database() NOT IN ('h2o_inventory_test', 'h2o_inventory_scratch', 'h2o_inventory_clean', 'h2o_inventory_devlike', 'h2o_inventory_rollback') THEN
    RAISE EXCEPTION 'ISOLATION GUARD: database is %, expected one of the four isolated databases', current_database();
  END IF;
  IF lower(v_dir) <> lower('C:/Users/jithi/h2o-inventory-testdb/data') THEN
    RAISE EXCEPTION 'ISOLATION GUARD: data directory is %, expected C:/Users/jithi/h2o-inventory-testdb/data', v_dir;
  END IF;
END
$guard$;
