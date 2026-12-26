-- Undo v144. Deletes the extra services saved on bookings.
ALTER TABLE bookings DROP COLUMN IF EXISTS extra_services;
NOTIFY pgrst, 'reload schema';
