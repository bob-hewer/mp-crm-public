# Calculations

The calculation runtime compiles expressions into typed nodes using its [parser](../../app/server/src/mp_crm/calculations/parser.py) and [type checker](../../app/server/src/mp_crm/calculations/type_checker.py). Formula, lookup and rollup definitions resolve against object and relation paths at publication. The runtime keeps expression interpretation and value conversion separate from SQL storage and invalidation.

## Formula parsing

The formula language uses the bounded lexer and Pratt parser. A source may contain up to 4,096 characters and 512 tokens. The parser caps syntax and AST depth at 32. The numeric runtime represents intermediates as exact fractions with a 4,096-bit limit on each numerator and denominator. The interpreter starts with a budget of 20,000 work units. [Lexer](../../app/server/src/mp_crm/calculations/lexer.py) · [Numeric bounds](../../app/server/src/mp_crm/calculations/numeric.py) · [Interpreter](../../app/server/src/mp_crm/calculations/interpreter.py)

A strict LALR prototype with Lark 1.3.1 reused the lexer and emitted the existing AST. Lark alone matched Pratt on 509 of 520 cases. Acceptance changed in three cases where Pratt compares decoded quoted text with syntax markers. Eight rejections differed in diagnostic class or message, including the nesting-limit diagnostic for an incomplete expression. The prototype tracked source positions internally. Formula publication errors expose the validation message and affected field through the HTTP 422 response.

Retain Pratt as the single parser. Lark expressed precedence and statement forms declaratively. Its 42-line grammar and 359-line adapter still needed the 219-line Pratt parser as fallback to match all 520 cases. The candidate added a direct dependency with a 113 kB wheel. On the same host with CPython 3.15.2, Pratt and the compatible candidate took about 19 and 85 microseconds per ordinary uncached input, and 6.8 and 82 milliseconds for import plus first parse, respectively. [Parser evaluation](https://github.com/bob-hewer/mp-crm-public/issues/32)

The client and server exercise the same formula fixtures for exact results, field references and resource limits. The server suites also cover typed literals, published formula behavior and malformed input. [Shared cases](../../app/client/tests/fixtures/formula-cases.json) · [Client tests](../../app/client/tests/unit/workflow-expression.test.ts) · [Server tests](../../app/server/tests/test_calculations_language.py)

## Recalculation and field paths

The [calculation ORM](../../app/server/src/mp_crm/orm/calculations) tracks dependencies and coordinates locking, read snapshots and bounded invalidation work. Changes can be handled in the originating operation or queued for deferred work. Consumers use a read fence where derived values must be coherent with source data. Preview runs against the draft source, and rebuild provides an explicit path for recalculating stored derived values.

Changing only table coloring advances the metadata publication revision and preserves stored calculation values. Edits that also change a formula use the ordinary calculation publication path.

Extending the language requires coordinated definition validation, runtime evaluation, value encoding and dependency analysis. Tests cover typed literals, rollup and lookup behavior, relation changes, deferred work and concurrent writers.

The field editor offers non-cyclic one-hop sources for direct calculations. A rollup filter can follow one additional hop from its terminal object. The server compiles authored paths of up to two hops, subject to type, cardinality, and cycle checks. Existing authored definitions and the choices exposed by the editor therefore have different path limits.

## Expression templates

Expression sources use Formualizer's Excel parser and scalar evaluator on the
server and in the browser. The shared
[function catalogue](../../app/resources/client/calculations/excel-functions.json)
declares the supported scalar functions and their result types. Tags bind the
compiled formula to typed inputs. Workbook ranges, arbitrary cell references and
volatile spreadsheet functions are outside the record contract. Workflow bindings
also accept Excel functions in the catalogue's binding profile. SQL filters expose
the profile's functions that can be compiled into their existing typed SQL.
Decimal Excel
results use spreadsheet numeric precision and the ordinary decimal field codec.

With a string tag outside a formula block, the source is a text template. Text
and punctuation outside blocks are copied verbatim. Each `{{ … }}` block
evaluates as a scalar formula. Legacy tag arrays retain their original
concatenation behavior. Date tags format the record's creation time in the
configured time zone. Direct source tags copy once by default, with options to
synchronize or to copy again when the relation path changes. A copy belongs to its
tag ID, source path and update mode.

Publication preserves stored values. Each materialized record retains its
applied template revision, tag copies and any raw sequence number. The background
rebuild applies the published revision. It uses the retained number when both
the applied and target templates include a number tag, with the target width.
If the target introduces a number, the rebuild allocates one. If it removes the
number, the rebuild clears that number from the record's expression state.
The rebuild writes record values and triggers dependent recalculation only for
changed results. A change to retained state can commit independently of a
visible value change in the same transaction.

A change of the inferred result type requires explicit confirmation. A published
calculation that depends on the field blocks the change. For an eligible
standalone field on a physical object, publication moves the previous column and
field identity to a flat field of the previous type. The original key gets a new
field identity and a typed column. The same transaction schedules a background
rebuild and preserves the raw sequence, copies and revision needed by that job.
The archive field may be kept visible in the object's settings.

Portable backups carry the counter in `counters` and the applied templates and
per-record state in `collaboration`. Select these sections with the expression
field definition and its records to carry the already assigned numbers and
copies into the destination.

The client evaluates draft values immediately when it has the necessary
inputs and the lazily loaded Formualizer runtime. An interactive new record uses
the raw number already reserved by its creation draft. Existing rows carry the raw number, or an empty number marker, for the
current materialized revision. Related and copied inputs use the revision-fenced
server draft projection. The existing preview controller retains the last
projection until the current draft response arrives.
