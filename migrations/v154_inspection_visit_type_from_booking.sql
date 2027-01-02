-- v154: correct the saved Visit Type on old inspection reports.
--
-- Why: the report form always started on "Installation", so many repair /
-- inspection / filter-change reports were saved with visit_type = 'installation'.
-- The app now shows the booking's type, but the saved value is still wrong.
-- This copies the booking's real type into submitted reports where it differs.
--
-- Safe: first saves a backup of every row it will change (table
-- inspection_reports_v154_backup). Undo: v154_inspection_visit_type_from_booking_undo.sql
--
-- Run on DEV first. Run on LIVE only after the user says yes.

-- ---- STEP 0 (optional, read only): how many rows will change, by type ----
-- select b.booking_type, r.visit_type as saved_now, count(*)
-- from inspection_reports r
-- join bookings b on b.id = r.booking_id
-- where r.status = 'submitted'
-- group by 1, 2 order by 1, 2;

-- ---- STEP 1: backup of the rows that will change ----
create table if not exists inspection_reports_v154_backup as
select r.id, r.visit_type
from inspection_reports r
join bookings b on b.id = r.booking_id
where r.status = 'submitted'
  and r.visit_type is distinct from (
    case b.booking_type
      when 'installation'      then 'installation'
      when 'quarterly_service' then 'filter_change'
      when 'annual_service'    then 'service'
      when 'general_service'   then 'service'
      when 'maintenance'       then 'filter_change'
      when 'repair'            then 'repair'
      when 'inspection'        then 'inspection'
      when 'relocation'        then 'relocation'
    end)
  and b.booking_type in ('installation','quarterly_service','annual_service',
                         'general_service','maintenance','repair','inspection','relocation');

-- ---- STEP 2: correct the saved value ----
update inspection_reports r
set visit_type = case b.booking_type
      when 'installation'      then 'installation'
      when 'quarterly_service' then 'filter_change'
      when 'annual_service'    then 'service'
      when 'general_service'   then 'service'
      when 'maintenance'       then 'filter_change'
      when 'repair'            then 'repair'
      when 'inspection'        then 'inspection'
      when 'relocation'        then 'relocation'
    end
from bookings b
where b.id = r.booking_id
  and r.id in (select id from inspection_reports_v154_backup);

-- ---- STEP 3: check (should show how many rows were changed) ----
select count(*) as rows_corrected from inspection_reports_v154_backup;
