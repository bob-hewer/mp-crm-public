# Queries

A [record query plan](../../app/server/src/mp_crm/records/query.py) binds an object and its authorized selection, typed filters, search fields and sort definition. Server-side query services compile predicates and permission scope into the selection before reading rows. The general record query validates limits between 1 and 100 and a nonnegative offset. Explicit sorting requires an active sortable scalar field.

The [query service](../../app/server/src/mp_crm/core/access/record_queries.py) owns record queries, counts, selections and labels. These operations need the same authorization scope to keep list contents, counts and bulk actions coherent. Filter and relation dependencies affect visibility even where a field is omitted from the response.

The [reader](../../app/server/src/mp_crm/records/reader.py) distinguishes stored projections from virtual outputs. Hydration is requested for specific fields and relations. Consumers use the query contract for tables, other views and record export to preserve field visibility and pagination semantics.

A condition operand stores its expression as `{"$expr": "source"}` for the
legacy language or `{"$expr": {"source": "source", "version": 2}}` for the
new arithmetic profile. The server validates version 2 before producing
SQL. The initial subset covers bounded integer arithmetic with addition,
subtraction and multiplication, text concatenation, equality, booleans,
conditionals, absolute value and coalescing for integer, short text and
boolean fields. Unsupported operations such as division are rejected during
validation. Both versions use the same permission scope and derive dependencies
from the parsed tree. A versioned filter remains editable in the condition
builder with its version retained.
