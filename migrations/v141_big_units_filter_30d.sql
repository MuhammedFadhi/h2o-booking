-- v141: bigger units (200 / 400 / 600 / 800 / 1200 GPD) get a 30-day filter
-- change by default instead of 90.
--
-- Only product_models.filter_interval_days changes. Existing customers' units
-- are NOT touched (no warranties row is updated, no due date moves). The new
-- value is used for newly registered units and for the next filter date after
-- each future filter change.
--
-- Only rows still on 90 are changed, so a value someone set on purpose stays.
-- No products are created: models that do not exist yet (e.g. 600 / 800 / 1200
-- GPD on a database that lacks them) are simply not matched.
--
-- STEP 1 — look first (changes nothing). Run this and check the list:
--   SELECT model_name, filter_interval_days FROM product_models
--    WHERE model_name ~* '^\s*(200|400|600|800|1200)\s*GPD' ORDER BY model_name;
--
-- STEP 2 — run the update below.

UPDATE product_models
   SET filter_interval_days = 30
 WHERE model_name ~* '^\s*(200|400|600|800|1200)\s*GPD'
   AND filter_interval_days = 90;

-- STEP 3 — check:
--   SELECT model_name, filter_interval_days FROM product_models
--    WHERE model_name ~* '^\s*(200|400|600|800|1200)\s*GPD' ORDER BY model_name;
-- Undo: v141_big_units_filter_30d_undo.sql
