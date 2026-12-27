-- Folio launch hardening: RLS + revoke Data API roles + unique email.
-- Safe to re-run. App uses DATABASE_URL (bypasses RLS); anon/authenticated must see nothing.

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key
ON public.users (lower(email))
WHERE email IS NOT NULL AND email <> '';

DO $$
DECLARE
    t text;
    has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
    has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
    FOREACH t IN ARRAY ARRAY['users', 'contacts', 'card_images', 'referrals']
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        IF has_anon OR has_auth THEN
            IF NOT EXISTS (
                SELECT 1 FROM pg_policies
                WHERE schemaname = 'public'
                  AND tablename = t
                  AND policyname = 'folio_deny_anon_auth'
            ) THEN
                EXECUTE format(
                    'CREATE POLICY folio_deny_anon_auth ON public.%I FOR ALL TO %s USING (false) WITH CHECK (false)',
                    t,
                    CASE
                        WHEN has_anon AND has_auth THEN 'anon, authenticated'
                        WHEN has_anon THEN 'anon'
                        ELSE 'authenticated'
                    END
                );
            END IF;
        END IF;
        IF has_anon THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
        END IF;
        IF has_auth THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', t);
        END IF;
    END LOOP;
END $$;
