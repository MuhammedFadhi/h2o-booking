-- Undo v143. Removes the FOC number function and its counter.
-- Only run this if NO FOC- invoice has been issued yet. If some exist, the
-- counter is lost and a new FOC number could repeat an old one.
DROP FUNCTION IF EXISTS public.next_foc_invoice_number();
DROP TABLE IF EXISTS invoice_counters_foc;
NOTIFY pgrst, 'reload schema';
