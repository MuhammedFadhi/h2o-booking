-- Undo v138. Deletes the saved paid amounts.
ALTER TABLE bookings DROP COLUMN IF EXISTS amount_paid;
NOTIFY pgrst, 'reload schema';
