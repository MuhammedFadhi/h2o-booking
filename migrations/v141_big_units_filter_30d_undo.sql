-- Undo v141: put the bigger units (200 / 400 / 600 / 800 / 1200 GPD) back to a
-- 90-day filter change. Existing customers' dates were never touched by v141,
-- so nothing else needs undoing.

UPDATE product_models
   SET filter_interval_days = 90
 WHERE model_name ~* '^\s*(200|400|600|800|1200)\s*GPD'
   AND filter_interval_days = 30;
