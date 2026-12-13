# Field Rules

Authored conditions belong to field settings. [Compilation](../../mp-backend/internal/core/expressions/rules.go) resolves their paths, operators and types against the proposed catalog. Invalid conditions can prevent publication. The [definition examples](FIELD_VALUES_GO.md#dynamic-rules) cover presentation, options, relation filters and validation.

| Decision | Source | When it matters |
| --- | --- | --- |
| Visible, editable, required | `settings.rules.visible`, `editable`, `required` | A match flips the corresponding static flag. Recompute from the base flag on every evaluation. |
| Available choices | Ordered `settings.optionRules` | The first matching entry restricts active keys. A rule can read the proposed or previously stored values. |
| Eligible target | `settings.filters` keyed by target object | The picker and the writer check the applicable [endpoint filters](QUERY_API_GO.md#relation-candidates). |
| Invalid value | `settings.rules.validation` | A matching `invalidWhen` rejects an affected command. The message describes the correction. |

Visibility controls presentation. It cannot grant record access or expose an input excluded by the [runtime visibility policy](GO_METADATA.md#hidden-record-fields). Apply the static capability and the current rule state together. Keep the existing field value while another edit changes the applicable conditions.

## Validation on record writes

[The record validator](../../mp-backend/internal/postgres/rule_validation.go) evaluates the proposed graph in the write transaction. Changing a rule input can make a previously omitted field mandatory. An unrelated patch can leave an older violation as a detail warning. See the [operation matrix](FIELD_VALUES_GO.md#validation-on-partial-updates) and [addressed errors](RECORDS.md#errors-and-warnings).

For browser forms, load the [versioned validation profile](FIELD_VALUES_GO.md#browser-editor) and the permitted local predicates. Use `ruleStates` for a record and `relatedRuleStates` for child drafts. A missing predicate or state gives no assurance that a write will pass. Use the validation endpoints for checks that require the current server state. Validation saves no edits and reserves no unique key.

A disclosed violation can include correction text. When the rule involves a restricted input, follow the [validation response contract](FIELD_VALUES_GO.md#browser-editor) for `invalid_value` and access failures. Keep private predicates out of the browser and render any correction text as plain text.

### Validating records selected by a relation

A relation rule may choose `relatedObject` and evaluate the whole predicate on each active linked record of that type. A match on any one record is sufficient. Inputs from the owner use `source`. For example, an order can check every linked entry against the order limit when it closes. Use [the related validation example](FIELD_VALUES_GO.md#validation-and-related-records) for `onEnter` and the distinction between validating a linked value and limiting new selections. Enforce the presence of a link with requiredness.
