# Generated record values in Go

The server assigns generated values to new records, including related nodes
and imports. Clients cannot submit them as edits. A draft returns them through
its authorized `preview`. A saved row returns them through ordinary field reads.

## Fields

Each `uuid` field has its own identifier, independent of record identity.
`settings.version` selects UUID v1, v4 (default) or v7. Version 1 uses a random
multicast node identifier.

Each `auto_number` field stores its formatted text. `prefix` and `suffix` default
to empty strings. `digits` defaults to 6 and sets the minimum width from 1 to 19.
Longer numbers retain every digit. `start` defaults to 1 and accepts integers
from 0 through 9007199254740991.

An `expression` can declare one named number input. For example, this field
returns `INV-00042 / 84` for the first record.

```json
{
  "type": "expression",
  "settings": {
    "expressionTemplate": {
      "source": "INV-{serial} / {{ {serial} * 2 }}",
      "tags": [{"id": "serial", "kind": "number", "digits": 5}],
      "start": 42
    }
  }
}
```

The tag ID must be a field-style identifier distinct from ordinary fields
and attributes on the object. A direct insertion in a template uses the
padded string. A formula, including a standalone `{serial}` or a formula block,
uses the integer. The compiled input stays on the server. Repeated references
share one value. Virtual and materialized expressions read the same private
integer keyed by record and field. A format change can alter their rendered
result while retaining the number.

## Assignment and ownership

PostgreSQL maintains a counter and a pool of released numbers for each
object and field key. Allocation first claims an eligible returned number,
then advances the counter if necessary. Concurrent writers lock the affected
row. A transaction rollback undoes the allocation. Raising the configured
start raises the lower bound for future allocations. Lowering it cannot
rewind a committed counter.

Opening a [creation draft](RECORDS.md#editing-a-server-side-draft) or adding new nodes through a patch reserves values by
authenticated owner scope, root object and draft UUID, node and field.
Redis owns the form and its renewable 24-hour lifetime. PostgreSQL owns
the reservations. Repeated opens reuse the reservations. Reads, validation,
formula evaluation and query planning never allocate numbers.

During maintenance, [`mpcrm cache clear`](../../mp-backend/internal/redis/cache.go)
leaves drafts, their command receipts and number reservations intact.
The ordinary Redis expiry still applies.

Saving freezes the Redis form and consumes its reservations in the SQL
transaction that writes the graph and its replay receipt. That receipt can
answer a retry even after the Redis form has disappeared. Unused reservations
for omitted nodes are released. A failed save keeps the previous reservation.
Explicit cancellation first removes the form in Redis, then returns the
unissued numbers. If the second step fails, the expiry scan can recover them.

The `reservation_cleanup` schedule scans up to 250 due reservations per
step every 15 minutes. It checks each distinct draft deadline in Redis without
refreshing it or holding an SQL transaction. Redis errors defer reclamation.
A single SQL statement checks the original deadlines again, skips locked rows,
updates extended deadlines and returns only numbers from successfully deleted
reservations. A concurrent save that consumed a reservation wins over cleanup.
UUIDs are discarded. An issued number stays consumed through edits, trash
and permanent deletion.

Publication fills missing values for existing rows before rebuilding
dependent expressions. The backfill uses creation order and UUID as a
tie-breaker. Previously stored UUIDs and formatted `auto_number` strings
remain intact. Changes to these generators use synchronous publication.
The [background plan](GO_SCHEMA_PLANS.md#admission-and-limits) excludes generator changes.
The [repository tests](../../mp-backend/internal/postgres/generated_values_test.go)
cover concurrent creation, purge and cleanup racing a save.
