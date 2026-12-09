-- Alpha.1/alpha.2 only. The connection uses the original installation owner.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '10s';
SET LOCAL mp_crm.legacy_runtime = :'legacy_runtime';
SET LOCAL mp_crm.legacy_publisher = :'legacy_publisher';
SET LOCAL mp_crm.legacy_restore = :'legacy_restore';

DO $adopt$
DECLARE
    runtime text := current_setting('mp_crm.legacy_runtime');
    publisher text := current_setting('mp_crm.legacy_publisher');
    restorer text := current_setting('mp_crm.legacy_restore');
    obsolete text[] := ARRAY[restorer, runtime, publisher];
    owner_oid oid := current_user::regrole;
    database_oid oid;
    schema_oid oid := 'public'::regnamespace;
    registered jsonb;
    crm_tables oid[];
    crm_sequences oid[];
    crm_routines oid[];
    role_name text;
    role_oid oid;
    item record;
    columns text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('mp-crm/legacy-database-owner', 0));
    SELECT oid INTO database_oid FROM pg_database
    WHERE datname=current_database() AND datdba=owner_oid AND NOT datistemplate;
    IF database_oid IS NULL OR current_user <> session_user OR current_database()='postgres'
       OR current_user = ANY(obsolete)
       OR (SELECT count(DISTINCT value) FROM unnest(obsolete) value) <> 3
       OR EXISTS (SELECT FROM unnest(obsolete) value
                  WHERE value !~ '^[a-z][a-z0-9_]{0,62}$' OR left(value,3)='pg_') THEN
        RAISE EXCEPTION 'A dedicated legacy CRM database and three distinct scoped roles are required';
    END IF;
    IF EXISTS (SELECT FROM pg_stat_activity WHERE datid=database_oid
               AND backend_type='client backend' AND pid<>pg_backend_pid()) THEN
        RAISE EXCEPTION 'Stop all CRM database clients before converting legacy ownership';
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname=ANY(obsolete)
               AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR NOT rolcanlogin)) THEN
        RAISE EXCEPTION 'The configured legacy service roles have unexpected attributes';
    END IF;

    SELECT contract.service_contract INTO registered
    FROM public.mp_deployment_state state
    JOIN public.mp_deployment_contract contract USING (version, format_version, factory_digest)
    WHERE state.singleton AND state.version IN ('0.1.0-alpha.1', '0.1.0-alpha.2');
    IF jsonb_typeof(registered) IS DISTINCT FROM 'object'
       OR NOT (registered ?& ARRAY['record_identity', 'mp_registry_object']) THEN
        RAISE EXCEPTION 'No supported installed alpha CRM deployment contract was found';
    END IF;

    SELECT ARRAY(
        SELECT c.oid FROM pg_class c
        WHERE c.relnamespace=schema_oid AND c.relkind IN ('r', 'p')
          AND (registered ? c.relname::text
               OR c.relname IN ('mp_deployment_state', 'mp_deployment_contract')
               OR EXISTS (SELECT FROM public.mp_registry_object r WHERE c.relname='record_' || r.key)
               OR (c.relname ~ '^rel_([a-z0-9_]+_[0-9a-f]{10}|unique_[0-9a-f]{32})$'
                   AND EXISTS (SELECT FROM pg_constraint fk JOIN pg_class src ON src.oid=fk.confrelid
                               JOIN public.mp_registry_object r ON src.relname='record_' || r.key
                               WHERE fk.conrelid=c.oid AND fk.contype='f' AND src.relnamespace=schema_oid)))
    ) INTO crm_tables;
    IF EXISTS (SELECT FROM pg_class WHERE oid=ANY(crm_tables) AND relowner <> owner_oid
               AND pg_get_userbyid(relowner) <> publisher)
       OR EXISTS (SELECT FROM pg_class WHERE relnamespace=schema_oid AND relkind IN ('r','p')
                  AND NOT (oid=ANY(crm_tables))) THEN
        RAISE EXCEPTION 'Unexpected database objects or ownership in the dedicated CRM schema';
    END IF;

    SELECT ARRAY(
        SELECT c.oid FROM pg_class c WHERE c.relnamespace=schema_oid AND c.relkind='S'
          AND (c.relname='mp_workflow_name_sequence'
               OR EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass
                          AND d.objid=c.oid AND d.refclassid='pg_class'::regclass
                          AND d.refobjid=ANY(crm_tables) AND d.refobjsubid>0 AND d.deptype IN ('a','i')))
    ) INTO crm_sequences;
    SELECT ARRAY(
        SELECT p.oid FROM pg_proc p
        WHERE p.pronamespace=schema_oid AND p.prokind='f'
          AND (p.oid IN (to_regprocedure('public.mp_publish_system_field(text,jsonb)'),
                         to_regprocedure('public.mp_publish_delete_identity(uuid)'),
                         to_regprocedure('public.mp_resolve_retained_attachments(text,text,text,uuid)'))
               OR EXISTS (SELECT FROM pg_trigger t WHERE t.tgfoid=p.oid AND t.tgrelid=ANY(crm_tables)))
    ) INTO crm_routines;
    IF EXISTS (SELECT FROM pg_class WHERE oid=ANY(crm_sequences) AND relowner<>owner_oid
               AND pg_get_userbyid(relowner) <> publisher)
       OR EXISTS (SELECT FROM pg_proc WHERE oid=ANY(crm_routines) AND proowner<>owner_oid
               AND pg_get_userbyid(proowner) <> publisher) THEN
        RAISE EXCEPTION 'Unexpected owner of a CRM sequence or routine';
    END IF;

    FOR item IN SELECT relname FROM pg_class WHERE oid=ANY(crm_tables) AND relowner<>owner_oid LOOP
        EXECUTE format('ALTER TABLE public.%I OWNER TO %I', item.relname, current_user);
    END LOOP;
    FOR item IN SELECT relname FROM pg_class WHERE oid=ANY(crm_sequences) AND relowner<>owner_oid LOOP
        EXECUTE format('ALTER SEQUENCE public.%I OWNER TO %I', item.relname, current_user);
    END LOOP;
    FOR item IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE oid=ANY(crm_routines) AND proowner<>owner_oid LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO %I', item.signature, current_user);
    END LOOP;

    FOREACH role_name IN ARRAY obsolete LOOP
        role_oid := to_regrole(role_name);
        IF role_oid IS NULL THEN
            CONTINUE;
        END IF;
        FOR item IN SELECT oid, relname FROM pg_class WHERE oid=ANY(crm_tables) LOOP
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', item.relname, role_name);
            SELECT string_agg(format('%I', attname), ', ' ORDER BY attnum)
            INTO columns FROM pg_attribute WHERE attrelid=item.oid AND attnum>0 AND NOT attisdropped;
            IF columns IS NOT NULL THEN
                EXECUTE format('REVOKE ALL (%s) ON TABLE public.%I FROM %I', columns, item.relname, role_name);
            END IF;
        END LOOP;
        FOR item IN SELECT relname FROM pg_class WHERE oid=ANY(crm_sequences) LOOP
            EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM %I', item.relname, role_name);
        END LOOP;
        FOR item IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE oid=ANY(crm_routines) LOOP
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', item.signature, role_name);
        END LOOP;
        EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), role_name);
        EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', role_name);
        IF to_regrole(publisher) IS NOT NULL THEN
            EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM %I', publisher, role_name);
            EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', publisher, role_name);
        END IF;
        -- PostgreSQL also checks references in other databases when dropping
        -- the role. Do not remove any remaining dependency or shared grant.
        IF EXISTS (SELECT FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=role_oid)
           OR EXISTS (
               SELECT FROM pg_auth_members membership
               WHERE role_oid IN (membership.roleid, membership.member, membership.grantor)
                 AND NOT (membership.roleid=role_oid AND membership.member=owner_oid)
                 AND NOT (role_name=restorer AND membership.roleid=to_regrole(publisher)
                          AND membership.member=role_oid)
           ) THEN
            RAISE NOTICE 'Retaining legacy role % because remaining dependencies cannot be attributed exclusively to CRM', role_name;
            CONTINUE;
        END IF;
        BEGIN
            EXECUTE format('DROP ROLE %I', role_name);
            RAISE NOTICE 'Removed legacy role %', role_name;
        EXCEPTION WHEN dependent_objects_still_exist OR insufficient_privilege THEN
            RAISE NOTICE 'Retaining legacy role % because PostgreSQL does not permit scoped removal', role_name;
        END;
    END LOOP;
END
$adopt$;
COMMIT;
