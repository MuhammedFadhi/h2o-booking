-- Undo v142: put every unit that v142 activated back to how it was (pending),
-- using the backup table v142 made. Only rows v142 changed are touched.

UPDATE warranties w
   SET status            = b.status,
       registration_date = b.registration_date,
       filter_expiry     = b.filter_expiry,
       service_expiry    = b.service_expiry,
       warranty_expiry   = b.warranty_expiry,
       activated_by      = b.activated_by,
       activated_at      = b.activated_at
  FROM warranties_v142_backup b
 WHERE w.id = b.id
   AND w.activated_by = 'admin (back end)';

-- Only after you checked the undo worked, you may remove the backup:
--   DROP TABLE warranties_v142_backup;
