-- Undo for v154: put the old saved Visit Type back from the backup table.
update inspection_reports r
set visit_type = x.visit_type
from inspection_reports_v154_backup x
where x.id = r.id;

-- Check: rows put back
select count(*) as rows_restored from inspection_reports_v154_backup;

-- Only after you are sure, remove the backup (optional):
-- drop table inspection_reports_v154_backup;
