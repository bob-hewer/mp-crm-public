# Field Rules

Field rules attach required, visible and editable conditions to field definitions. The [server implementation](../../app/server/src/mp_crm/records/field_rules.py) parses the shared filter syntax, reusing its matching semantics for a record snapshot. Source fields must be active eligible scalars on the same record. The field type determines which rules it supports. Computed fields allow visibility rules, and relation fields are outside the field rule feature.

The client evaluates rules over draft state to update the editing surface. The server independently checks submitted values during record preparation. Exact decimal literals and canonical date and timezone-bearing datetime strings keep the portable condition representation consistent. Authorization remains a separate requirement that both read and write paths must enforce.

Authored expressions can opt in to version 2 with the same [condition operand
format and operation subset](QUERIES.md). The browser and the server apply
that version's arithmetic and concatenation rules to the current-record
sources. Old rule definitions continue to use their original arithmetic.
The rule editor's insertion menu offers an explicit switch for eligible
comparisons. Applying the draft and saving the field publishes the selected
version. Reopening the rule restores its saved version.

[Field-rule tests](../../app/server/tests/test_field_rules.py) cover validation and execution. Schema publication must consider dependencies before changing a field referenced by another field's rule.
