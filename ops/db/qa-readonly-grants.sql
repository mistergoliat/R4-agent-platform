-- ADR-080 D1: the read-only group the console's QA pool logs in through (SELECT only). Idempotent. Run it as the QA
-- database's owner, then create the login role and grant it this group, e.g.:
--   CREATE ROLE <login> LOGIN PASSWORD '<from the secrets file>' IN ROLE r4_readonly;
-- No INSERT, UPDATE, DELETE, TRUNCATE or CREATE: the console can never write to QA, whatever the code does.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r4_readonly') THEN
    CREATE ROLE r4_readonly NOLOGIN;
  END IF;
END $$;

DO $$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['public', 'sales', 'graph', 'identity_verification'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO r4_readonly', s);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO r4_readonly', s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT ON TABLES TO r4_readonly', s);
  END LOOP;
END $$;
