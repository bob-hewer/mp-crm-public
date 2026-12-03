DECLARE
    protected jsonb := __PROTECTED__::jsonb;
    types jsonb := __TYPES__::jsonb;
    key text := command->>'key';
    operation text := command->>'operation';
    kind text := command->>'type';
    cfg jsonb := COALESCE(command->'config', '{}'::jsonb);
    table_name text := 'record_' || entity;
    qualified text := format('%I.%I', __SCHEMA_LITERAL__, table_name);
    column_name text := quote_ident(key);
    constraint_name text;
    index_name text;
    columns_sql text;
    sql_type text := types->>kind;
    rules text[] := ARRAY[]::text[];
    options text[];
    bound numeric;
    value jsonb;
    result uuid[] := ARRAY[]::uuid[];
    transfer_target text := command->>'target';
    present_pattern text;
    occupied boolean;
BEGIN
    IF entity <> 'User' OR NOT protected ? entity OR key IS NULL OR key !~ '^[a-z][A-Za-z0-9]{0,62}$'
       OR operation IS NULL OR jsonb_typeof(command) <> 'object' THEN
        RAISE EXCEPTION 'Invalid system publication capability' USING ERRCODE='42501';
    END IF;
    IF operation IN ('index_add','index_drop') THEN
        IF protected->entity->'indexes' ? key THEN
            RAISE EXCEPTION 'Built-in indexes are protected' USING ERRCODE='42501';
        END IF;
        index_name := 'ix_' || entity || '_' || key;
        IF octet_length(index_name) > 63 THEN
            RAISE EXCEPTION 'Invalid index name' USING ERRCODE='42501';
        END IF;
        IF operation='index_drop' THEN
            -- Never drop an unrelated table's index with a guessed name.
            IF NOT EXISTS (SELECT 1 FROM pg_class i JOIN pg_namespace n ON n.oid=i.relnamespace
                JOIN pg_index x ON x.indexrelid=i.oid JOIN pg_class t ON t.oid=x.indrelid
                WHERE n.nspname=__SCHEMA_LITERAL__ AND i.relname=index_name AND t.relname=table_name) THEN
                RAISE EXCEPTION 'Unknown system extension index' USING ERRCODE='42501';
            END IF;
            EXECUTE format('DROP INDEX %I.%I', __SCHEMA_LITERAL__, index_name);
            RETURN result;
        END IF;
        IF jsonb_typeof(command->'fields') <> 'array' OR jsonb_array_length(command->'fields') < 1
           OR command->>'method' NOT IN ('btree','gin_trgm') THEN
            RAISE EXCEPTION 'Invalid typed index' USING ERRCODE='42501';
        END IF;
        FOR key IN SELECT jsonb_array_elements_text(command->'fields') LOOP
            IF key !~ '^[a-z][A-Za-z0-9]{0,62}$' OR protected->entity->'fields' ? key
               OR NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class t ON t.oid=a.attrelid
                   JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=__SCHEMA_LITERAL__
                   AND t.relname=table_name AND a.attname=key AND a.attnum>0 AND NOT a.attisdropped) THEN
                RAISE EXCEPTION 'Only custom scalar columns may be indexed' USING ERRCODE='42501';
            END IF;
        END LOOP;
        SELECT string_agg(quote_ident(item) || CASE WHEN command->>'method'='gin_trgm'
            THEN ' public.gin_trgm_ops' ELSE '' END, ', ') INTO columns_sql
            FROM jsonb_array_elements_text(command->'fields') item;
        EXECUTE format('CREATE %s INDEX %I ON %s USING %s (%s)',
            CASE WHEN (command->>'unique')::boolean AND command->>'method'='btree' THEN 'UNIQUE' ELSE '' END,
            index_name, qualified, CASE WHEN command->>'method'='gin_trgm' THEN 'gin' ELSE 'btree' END,
            columns_sql);
        RETURN result;
    END IF;
    IF protected->entity->'fields' ? key OR sql_type IS NULL
       OR operation NOT IN ('add','drop','check','backfill','transfer_retained') THEN
        RAISE EXCEPTION 'Built-in columns and unknown types are protected' USING ERRCODE='42501';
    END IF;
    constraint_name := 'ck_field_' || replace((command->>'fieldId')::uuid::text, '-', '');
    IF constraint_name IS NULL OR protected->entity->'constraints' ? constraint_name THEN
        RAISE EXCEPTION 'Built-in constraints are protected' USING ERRCODE='42501';
    END IF;
    IF operation='transfer_retained' THEN
        IF transfer_target IS NULL OR transfer_target !~ '^[a-z][A-Za-z0-9]{0,62}$'
            OR transfer_target = key OR protected->entity->'fields' ? transfer_target
            OR NOT EXISTS (
                SELECT 1 FROM __SCHEMA__.mp_field_retirement r
                JOIN __SCHEMA__.mp_registry_object o ON o.key=r.object_key
                JOIN __SCHEMA__.mp_registry_field s ON s.object_id=o.id AND s.key=r.field_key
                JOIN __SCHEMA__.mp_registry_field t ON t.object_id=o.id AND t.key=transfer_target
                WHERE r.pending AND r.object_key=entity AND r.field_key=command->>'key'
                    AND r.decision_id=(command->>'decisionId')::uuid
                    AND s.type=kind AND t.type=kind AND s.id=(command->>'fieldId')::uuid
            ) THEN
            RAISE EXCEPTION 'Invalid custom field transfer' USING ERRCODE='42501';
        END IF;
        present_pattern := CASE
            WHEN kind IN ('attachments','multi_enum','multi_email','multi_url','multi_phone','string_array')
                THEN 'cardinality(%I) > 0'
            WHEN kind IN ('short_text','long_text','url','email','phone','enum')
                THEN '%I <> '''''
            WHEN kind IN ('rich_text','image') THEN 'jsonb_typeof(%I) <> ''null'''
            ELSE '%I IS NOT NULL' END;
        EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', qualified);
        EXECUTE format('SELECT EXISTS(SELECT 1 FROM %s WHERE %s)', qualified, format(present_pattern,transfer_target))
            INTO occupied;
        IF occupied THEN
            RAISE EXCEPTION 'Transfer destination is occupied' USING ERRCODE='23514';
        END IF;
        EXECUTE format('WITH moved AS (UPDATE %s SET %I=%I WHERE %s RETURNING record_id)
            UPDATE __SCHEMA__.record_identity i SET version=i.version+1, updated_at=now() FROM moved WHERE i.id=moved.record_id',
            qualified,transfer_target,key,format(present_pattern,key));
    ELSIF operation='add' THEN
        EXECUTE format('ALTER TABLE %s ADD COLUMN %I %s', qualified, key, sql_type);
    ELSIF operation='drop' THEN
        EXECUTE format('ALTER TABLE %s DROP COLUMN %I', qualified, key);
    ELSIF operation='backfill' THEN
        value := command->'value';
        IF kind IN ('attachments','string_array','multi_enum','multi_url') THEN
            EXECUTE format('WITH changed AS (UPDATE %s SET %I=ARRAY(SELECT jsonb_array_elements_text($1))
                WHERE %I IS NULL RETURNING record_id) SELECT coalesce(array_agg(record_id),ARRAY[]::uuid[]) FROM changed',
                qualified, key, key) INTO result USING value;
        ELSIF kind IN ('rich_text','image') THEN
            EXECUTE format('WITH changed AS (UPDATE %s SET %I=$1
                WHERE %I IS NULL RETURNING record_id) SELECT coalesce(array_agg(record_id),ARRAY[]::uuid[]) FROM changed',
                qualified, key, key) INTO result USING value;
        ELSE
            EXECUTE format('WITH changed AS (UPDATE %s SET %I=($1 #>> ''{}'')::%s
                WHERE %I IS NULL RETURNING record_id) SELECT coalesce(array_agg(record_id),ARRAY[]::uuid[]) FROM changed',
                qualified, key, sql_type, key) INTO result USING value;
        END IF;
    ELSIF operation='check' THEN
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', qualified, constraint_name);
        IF NOT (command->>'archived')::boolean THEN
            IF kind='boolean' AND cfg->'nullable'='false'::jsonb THEN
                rules := array_append(rules, format('%I IS NOT NULL', key));
            END IF;
            IF kind IN ('integer','decimal','currency','duration') THEN
                IF cfg ? 'min' THEN
                    bound := (cfg->>'min')::numeric;
                    rules := array_append(rules, format('%I >= %L::numeric', key, bound));
                END IF;
                IF cfg ? 'max' THEN
                    bound := (cfg->>'max')::numeric;
                    rules := array_append(rules, format('%I <= %L::numeric', key, bound));
                END IF;
                IF kind='duration' THEN rules := array_append(rules, format('%I >= 0 AND %I <= 315576000', key,key)); END IF;
                IF kind IN ('decimal','currency') THEN
                    rules := array_append(rules, format('%I <> ''NaN''::numeric AND %I <> ''Infinity''::numeric AND %I <> ''-Infinity''::numeric',key,key,key));
                    IF cfg ? 'precision' THEN
                        bound := (cfg->>'precision')::integer;
                        rules := array_append(rules, format('scale(%I) <= %L::integer',key,bound));
                    END IF;
                END IF;
            END IF;
            IF kind IN ('short_text','long_text','url') THEN
                IF cfg ? 'minLength' THEN
                    bound := (cfg->>'minLength')::integer;
                    rules := array_append(rules, format('char_length(%I) >= %L::integer',key,bound));
                END IF;
                IF cfg ? 'maxLength' THEN
                    bound := (cfg->>'maxLength')::integer;
                    rules := array_append(rules, format('char_length(%I) <= %L::integer',key,bound));
                END IF;
            END IF;
            IF kind IN ('enum','multi_enum') THEN
                SELECT array_agg(CASE WHEN jsonb_typeof(item)='string' THEN item#>>'{}' ELSE item->>'key' END)
                    INTO options FROM jsonb_array_elements(cfg->'options') item;
                rules := array_append(rules, CASE WHEN kind='enum' THEN format('%I = ANY(%L::text[])',key,options)
                    ELSE format('%I <@ %L::text[]',key,options) END);
            END IF;
            IF kind IN ('attachments','string_array','multi_enum','multi_url') THEN
                bound := coalesce((cfg->>'minItems')::integer,0);
                rules := array_append(rules, format('cardinality(%I) >= %L::integer',key,bound));
                bound := coalesce((cfg->>'maxItems')::integer,1000);
                rules := array_append(rules, format('cardinality(%I) <= %L::integer AND (cardinality(%I)=0 OR array_ndims(%I)=1) AND array_position(%I,NULL) IS NULL',key,bound,key,key,key));
            END IF;
            IF cardinality(rules)>0 THEN
                EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (%s)',qualified,constraint_name,array_to_string(rules,' AND '));
            END IF;
        END IF;
        EXECUTE format('ALTER TABLE %s ALTER COLUMN %I %s',qualified,key,
            CASE WHEN (command->>'required')::boolean AND NOT (command->>'archived')::boolean THEN 'SET NOT NULL' ELSE 'DROP NOT NULL' END);
    END IF;
    RETURN result;
END
