-- Run against the source installation or a database backup from the export.
-- With psql, use -XAt -o source-fields.json to write just the JSON value.
SELECT COALESCE(
    json_object_agg(f.id::text, o.key || '.' || f.key ORDER BY o.key, f.key),
    '{}'::json
)
FROM mp_registry_field AS f
JOIN mp_registry_object AS o ON o.id = f.object_id;
