# Relations

A relation definition binds stable endpoint identities to source and target objects. Cardinality and inverse projection are metadata contracts. The [relation graph](../../app/server/src/mp_crm/relations/graph.py) and [definitions](../../app/server/src/mp_crm/relations/definitions.py) govern endpoint resolution. A polymorphic target carries the object identity as well as a record identity, so the receiving context can distinguish permitted target types.

[Relation routes](../../app/server/src/mp_crm/api/relation_routes.py) separate stored-source queries, previews, candidate lookup, draft lookup and mutations. Queries and mutation services authorize the source, relationship and targets and account for record lifecycle. The editor keeps draft selections separate from persisted links.

The relation selector uses the [shared field segments](UI_COMPONENTS.md#expression-insertion-menus) for ordinary, multiple and polymorphic relations. The selector can open while membership is loading. Candidate selection and mutation wait for the full membership snapshot when the editor needs it to build the next value.

Filter operands open an anchored, searchable list from the relation picker button. Membership operators show selected records as removable chips using the [shared badge-based pill](../../app/client/src/core/ui/OptionPill.vue). Search stays in the picker. Each chip removal updates the operand without opening the picker. Filter candidate discovery uses the same authorized query as the relation filter API.

Relation storage is implemented under [ORM relations](../../app/server/src/mp_crm/orm/relations). Use the relation command path for links, since cardinality, inverse consistency, change recording and derived values depend on these mutations.
