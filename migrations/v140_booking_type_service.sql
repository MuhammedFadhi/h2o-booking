-- v140: allow the plain Service ('general_service') booking type.
-- Changes nothing if the database has no rule on booking_type, or already allows it.
DO $$
DECLARE def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'bookings'::regclass AND conname = 'bookings_booking_type_check';
  IF def IS NOT NULL AND def NOT LIKE '%general_service%' THEN
    ALTER TABLE bookings DROP CONSTRAINT bookings_booking_type_check;
    ALTER TABLE bookings ADD CONSTRAINT bookings_booking_type_check CHECK (booking_type IN
      ('installation','maintenance','repair','relocation','quarterly_service','annual_service','inspection','general_service')) NOT VALID;
  END IF;
END $$;
