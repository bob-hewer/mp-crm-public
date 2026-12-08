# Relations

A relation definition binds stable endpoint identities to source and target objects. Cardinality and inverse projection are metadata contracts. The [relation graph](../../app/server/src/mp_crm/relations/graph.py) and [definitions](../../app/server/src/mp_crm/relations/definitions.py) govern endpoint resolution. A polymorphic target carries the object identity as well as a record identity, so the receiving context can distinguish permitted target types.

[Relation routes](../../app/server/src/mp_crm/api/relation_routes.py) separate stored-source queries, previews, candidate lookup, draft lookup and mutations. Queries and mutation services authorize the source, relationship and targets and account for record lifecycle. The editor keeps draft selections separate from persisted links.

A configured picker filter can read a field through a selected to-one
relation. It uses the related form's values when the target is a draft and
the authorized record when it is stored. The picker excludes compatible
selections already used under a published unique field set. Save-time
constraints remain authoritative. [Related creation drafts](RECORDS.md#new-records-added-through-a-relation)

The [field UI reference](UI_COMPONENTS.md#relations) describes the quick search, native tags, expanded picker and card presentations. The relation context supplies the available records, filters and pagination. The expanded picker stays open when appending to a collection so the user can select the next record. Opening either menu can start a membership read. Candidate selection and mutation wait for the full membership snapshot when the editor needs it to build the next value. The create command continues to use the registered record creation form.

Filter operands use the same control with the filter candidate reader. A relation collection membership test takes one reference. An operator that accepts a list of references uses the multiple selector. Native tag removal updates the operand. The editor keeps user order and selections on other pages, identifies references by object and record, and preserves authorized labels separately from the query results.

Relation storage is implemented under [ORM relations](../../app/server/src/mp_crm/orm/relations). Use the relation command path for links, since cardinality, inverse consistency, change recording and derived values depend on these mutations.
