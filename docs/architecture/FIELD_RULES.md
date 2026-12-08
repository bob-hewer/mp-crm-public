# Field Rules

Field rules attach required, visible and editable conditions to field definitions. The [server implementation](../../app/server/src/mp_crm/records/field_rules.py) parses the shared filter syntax, reusing its matching semantics for a record snapshot. For these three presentation rules, source fields must be active eligible scalars on the same record. The field type determines which rules it supports. Computed fields allow visibility rules. Single, multiple and polymorphic relations support conditional visibility, requiredness and editability. The conditions read local scalar fields on the record that owns the endpoint.

The client evaluates rules over draft state to update the editing surface. The server independently checks submitted values during record preparation. Exact decimal literals and canonical date and timezone-bearing datetime strings keep the portable condition representation consistent. Authorization remains a separate requirement that both read and write paths must enforce.

On a relation field, a matching condition inverts the configured base flag.
For example, an optional relation with a matching requiredness condition
must have at least one target. The form reacts to edits of the controlling
field. Record writes evaluate the resulting values, including links already
stored when a patch omits the relation. Link changes also enforce the rules
on the affected inverse endpoint in the same transaction. Visibility controls
presentation. Field and record access policies still apply independently.

Authored expressions can opt in to version 2 with the same [condition operand
format and operation subset](QUERIES.md). The browser and the server apply
that version's arithmetic and concatenation rules to the current-record
sources. Old rule definitions continue to use their original arithmetic.
The left operand opens in the shared expression input with Fx always active.
For visibility, editability and requiredness, its insertion menu offers all
eligible local fields. For example, an assignee can become mandatory when
the order status changes. Existing direct references reopen as field tags.
Editing a reference into a calculation stores the expression on the condition.
Both operands read the same draft before the comparison.

The rule editor's insertion menu offers an explicit switch for eligible
comparisons. Applying the draft and saving the field publishes the selected
version. Reopening the rule restores its saved version.

[Field-rule tests](../../app/server/tests/test_field_rules.py) cover validation and execution. Schema publication must consider dependencies before changing a field referenced by another field's rule.

## Validation on record writes

In the field editor, **Invalid if** sits alongside the visibility, requiredness
and editability conditions. Choose an operator and a right operand. For a scalar rule, each condition, including one inside an AND or OR group,
compares the field being configured on the left. The right operand can use a literal, a compatible
field or a supported expression. New expression operands in the validation editor
default to version 2 where the field type and operator support it. For a polymorphic to-one link, select the
target object before selecting its field.

A field's `rules.validation.invalidWhen` describes the values to reject.
Its required `message` explains what to correct (1–512 characters after
trimming). Saving a field publishes the condition and message together.
For example, an integer quantity field can reject a negative value with
`{"invalidWhen":[{"field":"quantity","op":"lt","value":0}],"message":"Quantity cannot be negative."}`.
The payment example below uses the validation on a relation.

The server evaluates the shared predicate against the proposed record in the
write transaction. A partial update includes the persisted values of omitted
fields. A related operand follows the candidate relation and uses its current
authorized value. Only a true predicate rejects the write with the configured
reason. False and unknown comparisons pass this rule. Use an explicit null condition to
reject an absent value, or mark the field required. Errors while evaluating
a predicate still reject the write. Runtime record metadata
omits authored validation predicates. The error carries the target field and
the configured message, which is ordinary administrator-authored text.

Direct link, unlink and replacement commands also validate records whose rule
uses the changed relation. See [field error responses](API.md#field-validation-responses).

### Validating records selected by a relation

A validation attached to a relation can set `relatedObject` to an object at
that endpoint. Each linked record of that type is one candidate for the
entire `invalidWhen` group. By default both sides refer to that candidate, including a right-hand
operand reached through its own to-one relation. A right-hand field operand
with `"$scope": "owner"` reads the proposed value from the record that owns
the relation. This distinction matters when both objects have an `amount` field. Matching any candidate rejects the owner's write and identifies
the relation field on its form. An empty selection has no matching record;
requiredness controls whether it can be empty.

In the relation rule editor, the left operand uses the expression field with
the same insertion and Fx actions as the right operand. The insertion menu
selects the link itself or a field of an allowed target object. Each rule has
one target object so that every condition in an AND/OR group refers to the same
linked record. A direct field reference needs only the existing `field` key.
A calculated left operand additionally stores `left: { "$expr": ... }` on the
condition. Its anchor field supplies the result type and allowed comparison
operators. The expression uses the [condition expression profile](QUERIES.md).

The validator reads stored scalar values, including materialized results on the
target, and accepts a local scalar or a one-hop to-one source on the right.
An owner operand must be a stored input whose proposed value is available.
The server must be able to read every relevant member and operand for the
writing actor. A pending calculation, inaccessible source or selection above
the condition limit of 500 records prevents an unchecked write.

For example, apply this rule to `PaymentItem.serviceItem`. Its left operand
is the selected order line's outstanding balance. Its right operand is the
amount being entered on the payment allocation. Equality permits saving.

```json
{
  "relatedObject": "ServiceItem",
  "invalidWhen": [
    { "field": "dueAmount", "op": "lt", "value": { "$field": "amount", "$scope": "owner" } }
  ],
  "message": "The payment amount exceeds the outstanding balance of the order line."
}
```

By default the owner is checked on every save. Optional `onEnter` conditions
use the same left expression editor and are evaluated against the owner's proposed and previous values. The check
runs when the proposed values match and the previous ones did not, or when
creating a matching record. For example, configure the following rule on
`Payment.paymentItems` to check every allocation when posting the payment.

```json
{
  "relatedObject": "PaymentItem",
  "onEnter": [{ "field": "status", "op": "eq", "value": "completed" }],
  "invalidWhen": [
    { "field": "amount", "op": "gt", "value": { "$field": "serviceItem.dueAmount" } }
  ],
  "message": "A payment allocation exceeds the outstanding balance of its order line."
}
```

Saving an allocation checks its own amount against the current balance.
Posting a payment checks all its allocations again. An unrelated edit to a
posted payment does not enter the completed state a second time. These checks
use the balance of the order line. Its captured catalogue price remains a
separate lookup with copy semantics.
