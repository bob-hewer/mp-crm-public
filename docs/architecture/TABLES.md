# Tables

[Table queries](../../app/server/src/mp_crm/presentation/table_queries.py) combine a view's scope and displayed fields with the authorized record query. Columns can use record values or permitted related paths. Server-side pagination and sorting use validated descriptors. Mini-tables provide an embedded related view with their own layout and scope.

[RecordTable](../../app/client/src/core/records/views/RecordTable.vue) renders field-aware cells, selection and row actions. It uses responsive record cards on smaller screens and viewport management for large tables. Column visibility, ordering, widths and sort can be persisted through [preferences](PREFERENCES.md).

Inline edits use the common field draft and mutation lifecycle. Bulk commands bind the target set to the authorized selection contract.
