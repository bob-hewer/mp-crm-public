# Relations

A relation definition binds stable endpoint identities to source and target objects. Cardinality and inverse projection are metadata contracts. The [relation graph](../../app/server/src/mp_crm/relations/graph.py) and [definitions](../../app/server/src/mp_crm/relations/definitions.py) govern endpoint resolution. A polymorphic target carries the object identity as well as a record identity, so the receiving context can distinguish permitted target types.

[Relation routes](../../app/server/src/mp_crm/api/relation_routes.py) separate stored-source queries, previews, candidate lookup, draft lookup and mutations. Queries and mutation services authorize the source, relationship and targets and account for record lifecycle. The editor keeps draft selections separate from persisted links.

Relation storage is implemented under [ORM relations](../../app/server/src/mp_crm/orm/relations). Use the relation command path for links, since cardinality, inverse consistency, change recording and derived values depend on these mutations.
