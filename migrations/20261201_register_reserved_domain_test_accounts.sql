-- Register QA sign-ups as test accounts — by a STRUCTURAL rule, not a name.
--
-- Rule 27 (docs/INTEGRITY_REGISTER.md, R1): a test account is a boundary as
-- a whole, recorded in `test_accounts`. Until now it held only the smoke
-- account. Every other QA account (isolated workers, tutorial runs, the
-- calendar studio sign-ups) signed up with an address in a domain the IETF
-- reserves for testing and documentation (RFC 2606 / RFC 6761): example.com,
-- example.net, example.org and their subdomains, and the .test, .example,
-- .invalid and .localhost top-level domains. No real person can receive
-- mail there, so such an account cannot be a customer's.
--
-- Accounts with other addresses are NOT guessed from how they look
-- ("test@…" at a real provider may be a person); they are registered by
-- hand when the owner says so.
--
-- Only inserts registry rows; touches no user data. Re-runnable.

INSERT INTO public.test_accounts (user_id, label)
SELECT u.id, 'reserved test domain (RFC 2606/6761) sign-up'
FROM auth.users u
WHERE u.email IS NOT NULL
  AND lower(split_part(u.email, '@', 2)) ~ '(^|\.)example\.(com|net|org)$|\.(test|example|invalid|localhost)$'
ON CONFLICT (user_id) DO NOTHING;
