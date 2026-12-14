-- v138: money already collected on a booking (advance / part payment).
-- The balance is (order_total - discount_amount) - amount_paid.
-- Run on the DEV database first; run on live only when this goes live.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS amount_paid numeric(10,2)
  CHECK (amount_paid IS NULL OR amount_paid >= 0);
NOTIFY pgrst, 'reload schema';
