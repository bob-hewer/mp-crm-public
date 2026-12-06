# Calculations

The calculation runtime compiles expressions into typed nodes using its [parser](../../app/server/src/mp_crm/calculations/parser.py) and [type checker](../../app/server/src/mp_crm/calculations/type_checker.py). Formula, lookup and rollup definitions resolve against object and relation paths at publication. The runtime keeps expression interpretation and value conversion separate from SQL storage and invalidation.

The [calculation ORM](../../app/server/src/mp_crm/orm/calculations) tracks dependencies and coordinates locking, read snapshots and bounded invalidation work. Changes can be handled in the originating operation or queued for deferred work. Consumers use a read fence where derived values must be coherent with source data. Preview runs against the draft source, and rebuild provides an explicit path for recalculating stored derived values.

Changing only table coloring advances the metadata publication revision and preserves stored calculation values. Edits that also change a formula use the ordinary calculation publication path.

Extending the language requires coordinated definition validation, runtime evaluation, value encoding and dependency analysis. Tests cover typed literals, rollup and lookup behavior, relation changes, deferred work and concurrent writers.

The field editor offers non-cyclic one-hop sources for direct calculations. A rollup filter can follow one additional hop from its terminal object. The server compiles authored paths of up to two hops, subject to type, cardinality, and cycle checks. Existing authored definitions and the choices exposed by the editor therefore have different path limits.
