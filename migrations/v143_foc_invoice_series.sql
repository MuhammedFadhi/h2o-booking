-- v143: separate invoice number series for FOC (Free of Charge) invoices.
-- FOC invoices get FOC-2026-000001, FOC-2026-000002 ... from their own counter.
-- The normal counter (invoice_counters / next_invoice_number) is NOT touched,
-- so the INV- numbers that go to ZATCA stay gapless.
-- Run on the DEV database first; run on live only when this goes live.
CREATE TABLE IF NOT EXISTS invoice_counters_foc (
  year      int PRIMARY KEY,
  last_seq  int NOT NULL DEFAULT 0
);
ALTER TABLE invoice_counters_foc ENABLE ROW LEVEL SECURITY;  -- no policies: only the function below touches it

CREATE OR REPLACE FUNCTION public.next_foc_invoice_number()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  y int := EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Riyadh'))::int;
  n int;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admins only';
  END IF;
  INSERT INTO invoice_counters_foc(year, last_seq) VALUES (y, 1)
  ON CONFLICT (year) DO UPDATE SET last_seq = invoice_counters_foc.last_seq + 1
  RETURNING last_seq INTO n;
  RETURN 'FOC-' || y || '-' || lpad(n::text, 6, '0');
END;
$$;
GRANT EXECUTE ON FUNCTION public.next_foc_invoice_number() TO authenticated;
NOTIFY pgrst, 'reload schema';
-- Old invoices are not renumbered. Nothing existing is changed by this file.
