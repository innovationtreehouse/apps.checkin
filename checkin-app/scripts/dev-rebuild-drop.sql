-- Empties checkin_dev for db-rebuild-dev.yml, so `prisma migrate deploy` rebuilds it from scratch: drops the
-- schemas the migrations create (such as backfill), then everything in public. Public itself stays: the DML
-- role's grants and default privileges are set on it, and dropping it would need the infra bootstrap, which
-- rotates the dev passwords. One statement, so it applies whole or not.
DO $$
DECLARE
    stmt text;
BEGIN
    IF current_database() <> 'checkin_dev' THEN
        RAISE EXCEPTION 'dev-rebuild-drop refuses database %: it runs only on checkin_dev', current_database();
    END IF;

    FOR stmt IN
        SELECT format('DROP SCHEMA %I CASCADE', n.nspname)
        FROM pg_namespace n
        WHERE n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND n.nspname <> 'public'
    LOOP
        EXECUTE stmt;
    END LOOP;

    -- Tables take their indexes, constraints, owned sequences and row types with them.
    FOR stmt IN
        SELECT format('DROP %s IF EXISTS public.%I CASCADE',
                      CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW'
                                     WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
                      c.relname)
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
        ORDER BY CASE c.relkind WHEN 'v' THEN 0 WHEN 'm' THEN 0 WHEN 'S' THEN 2 ELSE 1 END
    LOOP
        EXECUTE stmt;
    END LOOP;

    FOR stmt IN
        SELECT format('DROP FUNCTION IF EXISTS public.%I(%s) CASCADE', p.proname, pg_get_function_identity_arguments(p.oid))
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.prokind IN ('f', 'p', 'w')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    LOOP
        EXECUTE stmt;
    END LOOP;

    -- Enums, domains and standalone composite types; a table's row type went with its table.
    FOR stmt IN
        SELECT format('DROP TYPE IF EXISTS public.%I CASCADE', t.typname)
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND (t.typtype IN ('e', 'd') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c'))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    LOOP
        EXECUTE stmt;
    END LOOP;
END $$;
