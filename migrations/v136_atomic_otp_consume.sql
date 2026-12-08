-- Apply to the DEV project only, after review.
-- =============================================================================
-- SA'DA H2O — v136  Atomic OTP verification + consumption
--
-- api/otp.js's 'verify' action used to do a plain SELECT, then decide
-- pass/fail/expire/lockout in JS, then a SEPARATE UPDATE/DELETE. Two
-- concurrent verify requests for the same phone (e.g. a double-tapped
-- submit button, or an attacker deliberately racing requests) could both
-- read the same `attempts` value before either write landed, so each one
-- individually looked like it was under MAX_ATTEMPTS even though together
-- they exceeded it — the brute-force lockout could be bypassed by
-- parallelizing requests instead of sending them one at a time.
--
-- This migration adds a single SECURITY DEFINER function that does the
-- whole read-check-write cycle inside one statement's implicit
-- transaction, using SELECT ... FOR UPDATE to serialize concurrent callers
-- on the same phone: the second of two simultaneous requests blocks until
-- the first's row lock is released (by its own COMMIT at the end of the
-- function call), then sees the first's already-applied attempts
-- increment/deletion, so lockout and single-use consumption are both
-- enforced exactly once no matter how many requests arrive in parallel.
--
-- Only ever called by the SERVICE ROLE (api/otp.js's admin client) — same
-- trust boundary as the table itself (migrations/v132_customer_otp.sql).
--
-- Idempotent. Safe to re-run.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.consume_customer_otp(
  p_phone text,
  p_code_hash text,
  p_max_attempts int
)
RETURNS text  -- 'ok' | 'wrong' | 'expired' | 'too_many' | 'not_found'
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rec customer_otps;
BEGIN
  SELECT * INTO v_rec FROM customer_otps WHERE phone = p_phone FOR UPDATE;

  IF v_rec IS NULL THEN
    RETURN 'not_found';
  END IF;

  IF v_rec.expires_at < now() THEN
    DELETE FROM customer_otps WHERE phone = p_phone;
    RETURN 'expired';
  END IF;

  IF v_rec.attempts >= p_max_attempts THEN
    DELETE FROM customer_otps WHERE phone = p_phone;
    RETURN 'too_many';
  END IF;

  IF v_rec.code_hash <> p_code_hash THEN
    UPDATE customer_otps SET attempts = attempts + 1 WHERE phone = p_phone;
    RETURN 'wrong';
  END IF;

  -- Success: single-use consumption.
  DELETE FROM customer_otps WHERE phone = p_phone;
  RETURN 'ok';
END;
$$;

REVOKE ALL ON FUNCTION public.consume_customer_otp(text, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_customer_otp(text, text, int) TO service_role;

-- verification (run separately):
-- SELECT public.consume_customer_otp('966500000000', 'deadbeef', 4);
