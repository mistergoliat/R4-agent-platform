-- ADR-071 D1/D2: the runtime group (rows only: SELECT, INSERT, UPDATE, DELETE) and its grants. Idempotent. deploy.sh runs
-- it as the owner (r4_production) right after the migrations, so a table or sequence a migration adds is granted before
-- any process starts. A new schema goes into the list below in the same PR that creates it.
-- No TRUNCATE, no TRIGGER, no REFERENCES, no CREATE: without them (and without owning the tables) the runtime roles cannot
-- disable or bypass the append-only triggers.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r4_runtime') THEN
    CREATE ROLE r4_runtime NOLOGIN;
  END IF;
END $$;

DO $$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['public', 'sales', 'graph', 'identity_verification'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO r4_runtime', s);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO r4_runtime', s);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO r4_runtime', s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE r4_production IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO r4_runtime', s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE r4_production IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO r4_runtime', s);
  END LOOP;
END $$;

-- The check deploy.sh asserts (must print 0): relations in those schemas the runtime group cannot read or write.
SELECT count(*) AS missing_grants
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public', 'sales', 'graph', 'identity_verification')
  AND c.relkind IN ('r', 'p', 'v')
  AND NOT (has_table_privilege('r4_runtime', c.oid, 'SELECT') AND (c.relkind = 'v' OR has_table_privilege('r4_runtime', c.oid, 'INSERT')));
