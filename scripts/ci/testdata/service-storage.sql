SELECT jsonb_agg(to_jsonb(storage) ORDER BY kind, name, definition)::text
FROM (
    SELECT 'table' AS kind, c.relname::text AS name, c.relkind::text AS definition
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind = 'r'
    UNION ALL
    SELECT 'column', c.relname || '.' || a.attname AS name,
        concat_ws('|', format_type(a.atttypid, a.atttypmod),
            a.attnotnull::text, pg_get_expr(d.adbin, d.adrelid)) AS definition
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE n.nspname = current_schema() AND c.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'constraint', c.relname || '.' || p.conname,
        pg_get_constraintdef(p.oid)
    FROM pg_constraint p JOIN pg_class c ON c.oid = p.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
    UNION ALL
    SELECT 'index', indexname, indexdef FROM pg_indexes
    WHERE schemaname = current_schema()
    UNION ALL
    SELECT 'trigger', c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND NOT t.tgisinternal
    UNION ALL
    SELECT 'function', p.proname, pg_get_functiondef(p.oid)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = current_schema() AND p.prokind = 'f'
    UNION ALL
    SELECT 'sequence', sequencename,
        concat_ws('|', data_type, start_value, min_value,
            max_value, increment_by, cycle, cache_size)
    FROM pg_sequences WHERE schemaname = current_schema()
) storage
