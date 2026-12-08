-- Run against the stopped legacy development instance's database, using its
-- bundled PostgreSQL administrator and psql -X -w -v ON_ERROR_STOP=1.
-- new_owner and legacy_publisher are role names. No password is sent to psql.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '10s';
SET LOCAL mp_crm.migration_owner = :'new_owner';
SET LOCAL mp_crm.migration_publisher = :'legacy_publisher';

DO $migration$
DECLARE
    target text := current_setting('mp_crm.migration_owner');
    publisher text := current_setting('mp_crm.migration_publisher');
    admin pg_authid%ROWTYPE;
    new_login pg_authid%ROWTYPE;
    old_publisher pg_authid%ROWTYPE;
    crm_database pg_database%ROWTYPE;
    crm_schema pg_namespace%ROWTYPE;
    eligible_owners oid[];
    crm_tables oid[];
    crm_functions oid[];
    installed_tables jsonb;
    already_transferred boolean;
    unexpected_object text;
    item record;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('mp-crm/legacy-database-owner', 0));
    SELECT * INTO admin FROM pg_authid WHERE rolname = current_user;
    SELECT * INTO old_publisher FROM pg_authid WHERE rolname = publisher;
    SELECT * INTO new_login FROM pg_authid WHERE rolname = target;
    SELECT * INTO crm_database FROM pg_database WHERE datname = current_database();
    SELECT * INTO crm_schema FROM pg_namespace WHERE nspname = 'public';

    IF current_user <> session_user OR NOT admin.rolsuper
       OR admin.rolpassword IS NULL OR admin.rolpassword NOT LIKE 'SCRAM-SHA-256$%'
       OR crm_database.datistemplate OR crm_database.datname = 'postgres' THEN
        RAISE EXCEPTION 'Use the bundled PostgreSQL administrator with SCRAM on the dedicated CRM database';
    END IF;
    IF target !~ '^[a-z][a-z0-9_]{0,62}$' OR target ~ '^pg_'
       OR target IN ('public', 'postgres', current_user, publisher)
       OR old_publisher.oid IS NULL OR NOT old_publisher.rolcanlogin
       OR old_publisher.rolsuper OR old_publisher.rolcreatedb OR old_publisher.rolcreaterole
       OR old_publisher.rolreplication OR old_publisher.rolbypassrls
       OR EXISTS (SELECT FROM pg_auth_members WHERE member = old_publisher.oid) THEN
        RAISE EXCEPTION 'Expected distinct CRM owner and unprivileged legacy publisher roles';
    END IF;
    already_transferred := new_login.oid IS NOT NULL AND crm_database.datdba = new_login.oid;
    IF already_transferred THEN
        IF crm_schema.nspowner IS DISTINCT FROM new_login.oid
           OR NOT new_login.rolcanlogin OR new_login.rolsuper OR new_login.rolcreatedb
           OR new_login.rolcreaterole OR new_login.rolreplication OR new_login.rolbypassrls
           OR new_login.rolpassword IS DISTINCT FROM admin.rolpassword
           OR EXISTS (SELECT FROM pg_auth_members WHERE new_login.oid IN (member, roleid))
           OR EXISTS (SELECT FROM pg_database WHERE datdba = new_login.oid AND oid <> crm_database.oid) THEN
            RAISE EXCEPTION 'The existing CRM owner has unexpected privileges or credentials';
        END IF;
        eligible_owners := ARRAY[new_login.oid];
    ELSE
        IF new_login.oid IS NOT NULL OR crm_database.datdba <> admin.oid
           OR crm_schema.nspowner IS NULL
           OR crm_schema.nspowner NOT IN (admin.oid, 'pg_database_owner'::regrole) THEN
            RAISE EXCEPTION 'The destination login already exists or the administrator does not own the CRM database and schema';
        END IF;
        eligible_owners := ARRAY[admin.oid, old_publisher.oid];
    END IF;

    IF EXISTS (SELECT FROM pg_stat_activity WHERE datid = crm_database.oid
                 AND backend_type = 'client backend' AND pid <> pg_backend_pid()) THEN
        RAISE EXCEPTION 'Stop the CRM database clients before transferring ownership';
    END IF;
    IF EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public', 'information_schema'))
       OR EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql'
                    AND (extname <> 'pg_trgm' OR extnamespace <> crm_schema.oid))
       OR EXISTS (SELECT FROM pg_event_trigger)
       OR EXISTS (SELECT FROM pg_largeobject_metadata)
       OR EXISTS (SELECT FROM pg_publication) THEN
        RAISE EXCEPTION 'The database contains objects outside the dedicated CRM schema';
    END IF;

    IF (SELECT count(*) FROM pg_class
        WHERE relnamespace = crm_schema.oid AND relkind = 'r'
          AND relowner = ANY(eligible_owners)
          AND relname IN ('mp_deployment_state', 'mp_deployment_contract', 'mp_registry_object')) <> 3 THEN
        RAISE EXCEPTION 'The database has no installed CRM deployment contract';
    END IF;
    SELECT contract.service_contract INTO installed_tables
      FROM public.mp_deployment_state state
      JOIN public.mp_deployment_contract contract USING (version, format_version, factory_digest)
     WHERE state.singleton;
    IF jsonb_typeof(installed_tables) IS DISTINCT FROM 'object'
       OR NOT (installed_tables ?& ARRAY['mp_registry_object', 'record_identity']) THEN
        RAISE EXCEPTION 'The active CRM deployment contract is missing or incomplete';
    END IF;

    -- Fixed storage is identified by its installed contract. Record tables are
    -- registered by key. Relation projections have generated names and record FKs.
    SELECT ARRAY(
        SELECT c.oid FROM pg_class c
        WHERE c.relnamespace = crm_schema.oid AND c.relkind = 'r'
          AND (installed_tables ? c.relname::text
               OR c.relname IN ('mp_deployment_state', 'mp_deployment_contract')
               OR EXISTS (SELECT FROM public.mp_registry_object o WHERE c.relname = 'record_' || o.key)
               OR (c.relname ~ '^rel_([a-z0-9_]+_[0-9a-f]{10}|unique_[0-9a-f]{32})$'
                   AND EXISTS (SELECT FROM pg_constraint fk JOIN pg_class src ON src.oid = fk.confrelid
                               JOIN public.mp_registry_object o ON src.relname = 'record_' || o.key
                               WHERE fk.conrelid = c.oid AND fk.contype = 'f'
                                 AND src.relnamespace = crm_schema.oid)))
    ) INTO crm_tables;
    SELECT c.relname INTO item FROM pg_class c WHERE c.relnamespace = crm_schema.oid
        AND (NOT (c.relowner = ANY(eligible_owners)) OR NOT (
             c.oid = ANY(crm_tables)
             OR (c.relkind = 'i' AND EXISTS (SELECT FROM pg_index i WHERE i.indexrelid = c.oid AND i.indrelid = ANY(crm_tables)))
             OR (c.relkind = 'S' AND (c.relname = 'mp_workflow_name_sequence'
                 OR EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
                   AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
                   AND d.refobjid = ANY(crm_tables) AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i'))))))
        ORDER BY c.relname LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Expected only CRM tables, their indexes and owned sequences with known owners: %', item.relname;
    END IF;

    SELECT ARRAY(
        SELECT p.oid FROM pg_proc p WHERE p.pronamespace = crm_schema.oid AND p.prokind = 'f'
        AND (p.oid IN (to_regprocedure('public.mp_publish_system_field(text,jsonb)'),
                       to_regprocedure('public.mp_publish_delete_identity(uuid)'),
                       to_regprocedure('public.mp_resolve_retained_attachments(text,text,text,uuid)'))
             OR ((p.proname IN ('mp_execution_immutable', 'mp_workflow_version_immutable', 'mp_queue_blob_deletion')
                  OR p.proname ~ '^(mp_rel_required_[a-f0-9]{20}_(source|target|t[a-f0-9]{20})|rel_unique_[a-f0-9]{32}_[0-9]+)$')
                 AND EXISTS (SELECT FROM pg_trigger t WHERE t.tgfoid = p.oid AND t.tgrelid = ANY(crm_tables))))
    ) INTO crm_functions;
    IF EXISTS (SELECT FROM pg_proc WHERE oid = ANY(crm_functions) AND NOT (proowner = ANY(eligible_owners))) THEN
        RAISE EXCEPTION 'A CRM function has an unexpected owner';
    END IF;
    SELECT pg_describe_object(n.classid, n.objid, n.objsubid) INTO unexpected_object
        FROM pg_depend n WHERE n.refclassid = 'pg_namespace'::regclass AND n.refobjid = crm_schema.oid
        AND NOT (n.classid = 'pg_class'::regclass -- Already checked each relation above.
                 OR n.classid = 'pg_extension'::regclass -- Already checked the extensions above.
                 OR (n.classid = 'pg_default_acl'::regclass AND EXISTS (
                        SELECT FROM pg_default_acl a WHERE a.oid = n.objid
                          AND a.defaclrole IN (admin.oid, old_publisher.oid, new_login.oid)))
                 OR (n.classid = 'pg_proc'::regclass AND n.objid = ANY(crm_functions))
                 OR (n.classid = 'pg_type'::regclass AND EXISTS (
                        SELECT FROM pg_type t LEFT JOIN pg_type element ON element.oid = t.typelem
                        WHERE t.oid = n.objid AND (t.typrelid = ANY(crm_tables) OR element.typrelid = ANY(crm_tables))))
                 OR EXISTS (SELECT FROM pg_depend m JOIN pg_extension e ON e.oid = m.refobjid
                            WHERE m.classid = n.classid AND m.objid = n.objid
                              AND m.refclassid = 'pg_extension'::regclass AND m.deptype = 'e'
                              AND e.extname = 'pg_trgm'))
        LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'The CRM schema contains an unexpected database object: %', unexpected_object;
    END IF;

    IF already_transferred THEN
        RETURN;
    END IF;
    -- PostgreSQL accepts an existing SCRAM verifier without hashing it again.
    -- Keep it inside this session and replace any potential SQL error context.
    BEGIN
        EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
                       target, admin.rolpassword);
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Could not create the CRM database owner';
    END;

    EXECUTE format('ALTER DATABASE %I OWNER TO %I', crm_database.datname, target);
    EXECUTE format('ALTER SCHEMA public OWNER TO %I', target);
    -- PostgreSQL moves a table's indexes, row types and owned sequences with it.
    FOR item IN SELECT relname FROM pg_class WHERE oid = ANY(crm_tables) ORDER BY oid LOOP
        EXECUTE format('ALTER TABLE public.%I OWNER TO %I', item.relname, target);
    END LOOP;
    IF to_regclass('public.mp_workflow_name_sequence') IS NOT NULL THEN
        EXECUTE format('ALTER SEQUENCE public.mp_workflow_name_sequence OWNER TO %I', target);
    END IF;
    FOR item IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE oid = ANY(crm_functions) ORDER BY oid LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO %I', item.signature, target);
    END LOOP;
END
$migration$;
COMMIT;
