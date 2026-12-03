# Record Exchange

Record exchange operates on rows for an existing object. The client handles spreadsheet and delimited-file parsing or serialization. The [import routes](../../app/server/src/mp_crm/api/record_import_routes.py) receive the table and mapping, and expose separate preview and apply commands. Mapping supports field conversion, authorized relation resolution and explicit fallbacks. An import can also request supported new fields through configuration services.

The [import service](../../app/server/src/mp_crm/core/access/record_import.py) reports row-level problems during preparation. Apply checks the import against the current model and writes through normal record commands. The [export service](../../app/server/src/mp_crm/core/access/record_export.py) uses authorized selection, field projections and related columns.

Use [configuration transfer](CONFIGURATION_TRANSFER.md) for model and application archive exchange, and [operations](../OPERATIONS.md) for full-instance backup and recovery.
