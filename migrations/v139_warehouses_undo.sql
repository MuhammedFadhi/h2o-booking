-- Undo v139. Deletes the warehouse list and the names saved on invoices.
ALTER TABLE invoices DROP COLUMN IF EXISTS warehouse_name;
DROP TABLE IF EXISTS warehouses;
NOTIFY pgrst, 'reload schema';
