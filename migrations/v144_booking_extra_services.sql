-- v144: more than one service on one booking (e.g. Filter Change + Relocation).
-- booking_type stays the main service (it drives the filter/service date reset);
-- extra_services holds the other ticked services.
-- Run on the DEV database first; run on live only when this goes live.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS extra_services text[];
NOTIFY pgrst, 'reload schema';
-- Old bookings stay empty. Nothing existing is changed by this file.
