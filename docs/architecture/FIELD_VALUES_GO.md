# Go record field values

A [published field definition](GO_METADATA.md) pairs a type with per-field settings. A [record graph](RECORDS.md) shares that catalog. Its field value carries the type key and one of two payloads, a sequence of role-keyed items or a sequence of typed record references. For example, `feeValue` and `feeCurrency` together form one `currency` value. Neither role can be saved on its own.

The shared [record codecs](../../mp-backend/internal/core/records/value.go) handle browser, integration and internal graph commands. They normalize the submitted JSON-compatible Go values and materialize columns or references only after validation succeeds. `ReadFieldValue` reconstructs a logical value from an authorized projection, including read-only fields. A missing field or hidden member of a compound value remains unavailable. Derived display names are independent of relation identity. The read path checks representation and keeps historical values readable when limits or allowed options change.

## Presence and requiredness

* Omission on update preserves the existing value. Explicit null clears a singular field. All stored members of a compound field must be provided together, and must all be set or all be null.
* A collection accepts an array or null, which clears it. Empty collections are returned as `[]`. A submitted collection has at most 2,048 items before normalization. Declared `minItems` and `maxItems` apply after normalization.
* Every new node must satisfy its active, unconditionally required business fields after [creation defaults](#creation-defaults) have been applied. If the caller cannot supply a required field, creation fails without revealing the inaccessible field. Server-produced audit values are assigned in persistence. A required relation can be supplied from either endpoint in the graph. The repository checks the resulting edges. An explicit empty assignment to a required field is invalid, even if the stored value is already empty. An unrelated update may leave an older value empty. See [validation on partial updates](#validation-on-partial-updates).
* Required text must contain a non-whitespace character. Zero and false are present. Optional ordinary text preserves spaces and empty strings, subject to declared length limits. Explicit `preserveEmpty: false` on long text converts an empty string to null. A required collection or relation must have a member. Null cannot satisfy a required JSON field.
* Publication permits old empty values when requiredness is enabled. A fully readable, unfilled required field can produce a nonblocking warning on the detail view. A partial projection cannot establish that an entire field is empty.

## Creation defaults

A field type that declares `settings.defaultValue` accepts a static literal. The [publication check](../../mp-backend/internal/core/records/defaults.go) uses the same field codecs as a record command, including bounds, active enum keys, normalization and requiredness. Invalid literals fail publication with `invalid_default` at the field's `/settings/defaultValue` path. A null setting disables the default.

Use the field's wire value for a scalar or collection. For a single compound field use an object keyed by logical role. All roles must be present. For example, the following field definitions produce the attributes `qty`, `priceValue`, `priceCurrency` and `stages`.

```json
{
  "qty": {"type": "integer", "settings": {"required": true, "defaultValue": 2}},
  "price": {"type": "currency", "settings": {"defaultValue": {"value": "3.25", "currency": "RUB"}}},
  "stages": {"type": "multi_enum", "settings": {"options": ["a", "b"], "defaultValue": ["a"]}}
}
```

The [record repository](../../mp-backend/internal/postgres/records_defaults.go) applies a default when every input attribute of that field is absent from a new node. It checks the current actor's read and create permissions for the field and all its stored roles. An inaccessible or read-only field receives no default. An inaccessible required field still prevents creation. Presence of any role suppresses the entire default, so an incomplete currency value still fails validation. Explicit null clears a nullable field and fails for a required field. False, zero, empty text and an empty collection are explicit inputs subject to their own constraints.

The same rules apply to the root, new related records and imported rows. Existing records keep omitted values on updates. Defaults participate in conditions, query substitutions, calculations and final validation. They do not bypass uniqueness, dynamic rules or the transaction's access checks. Publishing a default leaves saved rows untouched.

The [private draft preview](CALCULATIONS.md#private-draft-results) returns applicable defaults separately from the owner's edits. Use that response to initialize the form. To keep a particular value across changes to the definition, explicitly assign it. Leaving a field unassigned lets the next preview and save apply the current publication. Clearing an existing suggestion requires the explicit empty value for its type.

## Factory types

Scalar types use one typed PostgreSQL column for each stored role. Ordinary collections use one JSONB column containing whole items in order. A scalar collection sends an array of primitives. Compound collections send an array of objects with role names as keys. The read and write forms of a single stored role use the generated attribute key.

| Field types | Logical Go value and JSON | Physical representation and validation |
|---|---|---|
| `short_text`, `long_text` | UTF-8 string | `text`. U+0000 is invalid. Length bounds count Unicode code points. Local options on free text are suggestions. |
| `boolean` | Go `bool`, JSON Boolean | `boolean`. An explicit null is refused when `nullable` is false. No numeric or textual coercion. |
| `integer`, `duration` | Go `int64`, JSON integer number | `bigint`. Inclusive min/max. Duration is whole seconds from 0 to 315,576,000. See arithmetic below. |
| `decimal` | Exact decimal text, JSON string | `numeric`. Plain base-ten notation up to 1,000 characters, optional minus and fraction. A JSON numeric token with the same plain grammar is also accepted and normalized to text. Exponents, floats supplied by Go callers and leading zeroes on the integer part are rejected. Min/max compare exact values. Explicit precision limits fractional digits, including trailing zeros. No implicit rounding. |
| `currency` | One item with decimal `value` and string `currency`. JSON uses the generated `Value` and `Currency` suffixes. | `numeric` and `text`. Same decimal rules. The unit is a three-letter uppercase code. A fixed `settings.currency` restricts the allowed code. The [manual currency choices](PREFERENCES.md#currency-choices) and `settings.defaultCurrency` only guide the editor. No conversion between units. |
| `date` | String `YYYY-MM-DD` | `date`. A real calendar date from year 0001 to 9999. No time zone. |
| `datetime`, `createdAt`, `updatedAt` | Timestamp string with timezone, returned in UTC | `timestamptz`. RFC 3339 with a numeric offset or Z. Excess nonzero fractional digits beyond PostgreSQL microseconds are refused. Audit values are server-owned. |
| `email`, `multi_email` | One mailbox string or an ordered string array | `text` or JSONB. Outer whitespace removed. A plain address is required. Domain is lowercased. No DNS check. Text limits apply to each normalized address. |
| `phone`, `multi_phone` | One international number string or an ordered array | `text` or JSONB. Apply the [international phone check](#international-phone-numbers) and text limits to each number. |
| `url`, `multi_url` | One URL string or an ordered array | `text` or JSONB. Outer whitespace removed. Each URL requires HTTP or HTTPS and a host. A single host label such as `https://intranet` is allowed. No request is sent. Declared length limits apply. |
| `enum`, `multi_enum` | One stable option key or an ordered array of keys | `text` or JSONB. String options and object options use their keys. Inactive keys cannot be assigned. Option keys are case-sensitive and match `^[A-Za-z][A-Za-z0-9_-]{0,62}$`. This applies to catalog entries, tags and custom keys. `allowCustomOptions` accepts a new key without changing the catalog. Multi-enum keeps the first occurrence of each key. Ordinary [choice catalogs](#contacts-and-shared-choices) resolve at publication. [System tags](#system-tags) use live choices. [Option rules](#dynamic-rules) narrow the active choices for a record. |
| `contact`, `multi_contact` | A `kind`, `value`, `label` tuple or an ordered array of these tuples | Three text columns or JSONB. Each item uses the corresponding email, phone or URL codec. |
| `string_array` | Ordered string array | JSONB, item count bounds. Free-text suggestions do not restrict stored strings. |
| `checklist` | Ordered array of objects such as `[{"text":"Review","checked":false},{"text":"Review","checked":true}]` | JSONB. Each item requires exactly two roles, a string `text` containing a non-whitespace character and a Boolean `checked`. Repeated items keep their positions and independent completion states. Writes replace the whole list. The [same rules apply to defaults](#creation-defaults). |
| `attachments` | Ordered array of distinct canonical UUID strings | JSONB, item count bounds. The [attachment service](GO_ATTACHMENTS.md) checks receipts in the graph transaction. A stored identifier is never an authorization to download a file. |
| `rich_text` | [Versioned Document](#versioned-documents) | One validated Tiptap document in JSONB. |
| `image` | [Image receipt value](GO_ATTACHMENTS.md#images-and-avatars) or `null` | JSONB. Submit the original ID, crop and generated variant metadata together. The server verifies the complete receipt before binding. |
| `uuid`, `auto_number` | Server-owned canonical UUID string or text | `uuid` or `text`. The [generator](GO_GENERATED_VALUES.md) owns assignment and backfill. Record identity is allocated separately. |
| `relation`, `createdBy`, `updatedBy` | One `Ref{Object, ID}`. Write the generated ID attribute. | A UUID foreign key. Target type is fixed. Name is derived and can be withheld independently of the ID. Audit references are server-owned. |
| `parent` | One typed reference. Write the generated ID and parent type attributes together. | UUID reference to a typed identity, constrained to the published target allowlist. Name is derived. |
| `relation_many`, `parent_many` | Typed references. Write an array of objects with `id` and, for polymorphic links, `parentType`. | Endpoints share an edge table or read an inverse from a foreign key. Duplicate IDs are rejected. Link order is not persisted. Stored membership may exceed the replacement limit when links accumulate over time. Names are read-only. |
| `password_hash` | Reserved credential field | Excluded from record writes, projection and logical-value reads. [IAM](AUTHENTICATION.md#browser-credentials-in-go) moves existing verifiers into private storage and leaves this column empty. |
| `expression`, `lookup`, `rollup` | Read-only scalar of the inferred kind | [Computed fields](CALCULATIONS.md#computed-fields-in-go) support stored and virtual results. |

Custom types made only of stored scalar roles use the same scalar codecs and tuple rules. Relation shapes with additional roles that need a resolver cannot be round-tripped by this repository. An unsupported composition cannot silently discard a role.

## International phone numbers

Apply the same check to `phone`, each `multi_phone` member and every `kind: "phone"` value in `contact` and `multi_contact`. This includes draft edits, validation without saving and record writes.

1. Trim Unicode `White_Space` at both ends, including U+0085 and excluding U+FEFF. The remaining text must match `^\+[1-9][0-9]{1,14}$`. A national number without a calling code, an extension or internal formatting fails. The editor can format the display and must submit the international value. The [region settings](PREFERENCES.md#phone-regions) guide manual input only.
2. Require `isPossiblePhoneNumber(number)` with the editor's default `min` metadata. This uses the international calling code, the regional plan for shared codes and the allowed national lengths. For example, `+376222222` and `+37622222222` pass and `+3762222222` fails. A possible number can have an unknown range, as in `+12005550123`. The editor may warn based on `isValidPhoneNumber`. The warning allows saving.
3. Apply the configured text limits and store the trimmed input. Any dialing prefix interpretation inside the length check leaves the submitted digits intact.

A malformed number, unknown calling code or impossible length returns `invalid_phone` in `issues`, with a pointer such as `/phones/1` or `/contacts/1/value` for an array. A single contact identifies the generated value attribute. The usual [presence rules](#presence-and-requiredness) apply to omitted and cleared values. The check applies when assigning a phone. Reading an older record or changing an unrelated field preserves its stored number.

Go uses [generated plans](../../mp-backend/internal/core/records/phone_plans_generated.go) derived from the exact packages pinned in [the editor](../../mp-frontend/package.json). The server needs no JavaScript runtime or external lookup. Run the [phone parity check](../TESTING.md#international-phone-validation) when updating the dependencies.

## Contacts and shared choices

Use all three generated attributes for a single contact. A collection uses role names inside each item. For example, a request to create or update a record can supply this `values` member.

```json
{
  "values": {
    "officeKind":"phone","officeValue":"+12025550129","officeLabel":"Office",
    "contacts":[{"kind":"email","value":"sales@example.test","label":"Sales"}]
  }
}
```

The supported kinds are `email`, `phone` and `url`. Value length constraints apply after the corresponding scalar normalization. An unsupported kind reports `invalid_contact_kind`. A malformed collection value identifies its item and role, for example `/contacts/0/value`. Use the logical key `contacts` to project the field and the attribute `contactsValue` to test membership in the values.

Every published `enum` and `multi_enum` uses a catalog. The [metadata publisher](GO_METADATA.md) creates one when a new field supplies choices directly or has no initial choices. Existing references keep their UUID. A list can exist before its first consumer, and any number of objects can refer to it. An empty list offers no choices. A field with `allowCustomOptions` still accepts custom keys.

`GET /api/web/admin/metadata/catalogs` returns the `optionCatalogs` map keyed by UUID to a reader with `catalogs.read`. Object readers with this grant also receive the map from `GET /api/web/admin/metadata`. The read-only flag `multiUse` tells the editor when more than one field uses a catalog, including hidden fields, without listing those fields. Factory catalogs carry `readOnly`. A catalog used by a pipeline stage field or selector carries `pipelineBound`. This disables adding options from records for every field using that catalog. Administrators can still edit an ordinary catalog subject to pipeline validation. Sharing a catalog alone does not restrict option creation.

For an ordinary catalog use `PUT /api/web/admin/metadata/catalogs` with `catalogs.update`, the current metadata revision and the session CSRF header. A stale revision returns a conflict.

```json
{
  "revision": "<current metadata digest>",
  "id": "7fe7314b-e496-45d2-8b2f-b60e445db0d1",
  "key": "salesChannels",
  "name": "Channels",
  "names": {"ru":"Каналы"},
  "options": ["direct", {"key":"web","label":"Website","labels":{"ru":"Сайт"},"color":"primary","icon":"world"}]
}
```

Supply a new UUID and a unique catalog key matching `[a-z][a-zA-Z0-9_]{0,127}` on creation. Older lists may lack a key until the first assignment. Renaming a key preserves the UUID used by fields. The trimmed name and each optional `names.ru` or `names.en` caption can contain up to 128 characters. An option uses its own key, a base `label` and optional `labels.ru` and `labels.en` translations of up to 120 characters each. Use a [palette name](../../mp-backend/internal/core/fieldtypes/option.go) for `color` and a Tabler name such as `star-filled` for `icon`. Existing RGB colors and imported icon names can remain unchanged.

A field declaration keeps only a reference.

```json
{
  "channel": {
    "type": "enum",
    "settings": {"optionSource":{"kind":"catalog","catalogId":"7fe7314b-e496-45d2-8b2f-b60e445db0d1"}}
  }
}
```

The [catalog loader](../../mp-backend/internal/core/metadata/option_catalogs.go) rejects unresolved references, reserved identifiers and inline choices combined with a catalog reference. Readers receive the effective choices through the authorized field’s `settings.options`. The web editor also receives the visible `settings.optionSource`. Use [availability rules](#available-options) for row-specific choices.

Saving replaces the entire list. Omit an option to delete it. The publisher preserves existing record keys and versions, including records in the trash. The browser hides unavailable keys on closed lists. Editing another field leaves these values untouched. Explicit assignment must satisfy the current choices and rules. Recreating the same key makes the stored selection visible with its new captions, color and icon. A default, option rule or pipeline that still requires the removed key can prevent publication. Change those dependencies first. The UUID binding of a published field and the IDs of retained options remain stable.

The field editor can submit `catalogOptions` alongside `revision` and `objects` to both `POST /api/web/admin/metadata/preview` and `POST /api/web/admin/metadata`. The map takes existing catalog UUIDs as keys and complete option arrays as values. Each catalog must occur on a submitted field after protection filtering. The [publisher](../../mp-backend/internal/core/metadata/publication/options.go) keeps its UUID, key and names. The same candidate applies to every consumer. The live `metadata.update` and `catalogs.update` checks, transition checks, SQL transaction and recovery journal cover the field and the list together. A rejection leaves both unchanged. Background schema plans cannot include these edits.

### Adding choices from a card

The [browser command](../../mp-backend/internal/api/web/options.go) `POST /api/web/options` accepts `object`, `id`, `field`, `label`, optional `locale` (`ru` or `en`) and, for a private draft, its current `draftRevision`. The server loads the caller’s draft. It checks read access to the row and field and permission to edit that field in the current record or create it in the draft. Only an ordinary `enum` or `multi_enum` with `allowCustomOptions` can offer this command. Factory lists, system tags and lists used for pipeline stages or selectors are excluded. The field’s binding determines the catalog. A new choice becomes available to every field using that catalog.

The [choice builder](../../mp-backend/internal/core/records/options.go) looks up an unambiguous active name in the base label and translations, ignoring case. An inactive or ambiguous match fails. Otherwise the server generates a unique key and appends the label and its supplied translation. The [publication transaction](../../mp-backend/internal/postgres/options.go) repeats the permission check against the prior revision and verifies that the append is the only change. The response includes `key`, `catalogId`, `revision` and the complete `options` array. The card saves the selected key separately under its normal validation rules. Canceling the card leaves the published choice available. A concurrent metadata edit may require refreshing the record schema and trying again.

### System tags

The reserved `tags` field uses an ordered array of keys in storage and browser requests. The integration API represents each selection by name. The [record store](../../mp-backend/internal/postgres/tags.go) keeps one versioned list in `mpcrm_records.tag_catalog`. This lets a card add an option without republishing the schema, changing an object definition or granting access to the metadata editor. The system list is limited to 1,000 items and a 1 MiB settings document. Concurrent edits share one version. A larger or frequently edited directory would require a different write strategy.

The [session API](../../mp-backend/internal/api/web/tags.go) exposes `/api/web/tags`. GET returns the version and items to users who can read the field or the metadata directory. POST accepts `object`, `id`, a `label`, optional `locale` (`ru` or `en`) and, for drafts, `draftRevision`. On creation the supplied label becomes the base name and, if a locale is given, the translation for that language alone. Reusing an existing tag leaves its translations unchanged. It checks the source row or draft and field permissions. A matching active name in the base label or either translation returns its existing key. Names are unique across tags so the lookup is unambiguous. A card saves the returned key separately.

Each option has a base `label`, optional `labels.ru` and `labels.en`, an optional Tabler `icon` in kebab case, and a `color`. The [palette](../../mp-backend/internal/core/fieldtypes/option.go) accepts `primary`, `secondary`, `neutral`, Tailwind color names without the shade suffix and six-digit RGB hex values. A new tag defaults to `neutral`. The base label and each translation allow up to 128 Unicode code points.

Administrators PUT the complete list with its current version. A new tag accepts an explicit option key or an empty string to request [generation](../../mp-backend/internal/core/records/tags.go). The editor leaves generation to the server. Editing a tag name in the catalog or on a card updates the base label and the active locale together, keeping other translations. The server generates eight random lowercase hexadecimal characters with the first in `a` through `f` to satisfy the shared option codec, retrying collisions with current or explicitly supplied keys. Existing keys keep their spelling. A key carries no business meaning. The catalog retains no permanent history of deleted keys. Edits and translations retain the published key. Omitting a tag deletes its definition and advances the catalog version used by the editor cache. Existing records keep the stored key and their versions. The UI hides keys missing from the list. Recreating the same key makes those selections visible with the new label, icon and color.

The [integration API](../../mp-backend/internal/api/v1/tags.go) exposes `GET /api/v1/tags` to keys with `records:read` and access to a tag field on at least one visible object. It returns `{"items":[{"label":"Urgent","color":"orange","active":true}]}` with translations, icon and description when present. A picker can load this list directly and offer active labels. The [OpenAPI projection](../../mp-backend/internal/api/v1/openapi_projection.go) includes the directory and tag search only when the caller can discover a system tag field. The v1 editor schema retains the multi-choice option shape with the base label in both `key` and `label`.

The [record repository](../../mp-backend/internal/postgres/api_tags.go) accepts `"tags":"Urgent"` or `"tags":["Urgent","Follow up"]` in v1 record values. Assignment requires permission to read and write the target tag field, including for a related record in the same graph. Reading the directory through a different object grants no additional access. Assignment replaces the selection. Omission on update preserves it, and `[]` or `null` clears it. A nonempty assignment accepts up to 1,000 strings. After trimming, each must have 1–128 characters. The first occurrence determines order and the spelling of a new name. Case-insensitive matches across the base and translated names collapse to one selection. Existing inactive entries still require the [assignment checks](../../mp-backend/internal/postgres/tag_validation.go) below. New names enter the shared catalog with neutral color. The serializable record transaction owns catalog changes, so a failed write rolls them back and a concurrent retry resolves the original names again. For a chunked batch this guarantee applies to each committed page.

After authorization and rule evaluation, v1 returns the current base names in an array, including [related display values](QUERY_API_GO.md#related-display-fields). Deleted options have no public name and are omitted. Renames and deletions can therefore change the returned names without changing the record version. Use [tag lookup](QUERY_API_GO.md#system-tag-lookup) for exact matching. Integrations previously sending internal keys must switch to names. Every input string is treated as a name, even if it resembles a key. A rename preserves stored selections, but an automation that later writes the old spelling can create a new tag. Refresh the directory before reusing a choice.

The [write validator](../../mp-backend/internal/postgres/tag_validation.go) checks the current directory inside the record transaction. Duplicate keys fail. A readable, previously selected inactive or deleted option may remain on that record or be removed by replacing the field. New assignments require an active option. A recurring task copies only active tag keys to its successor. Both [v1 import](GO_LEGACY_IMPORT.md#archive-checks) and [native transfer](RECORD_EXCHANGE.md#export-a-selection) skip system tags.

## Numbers and operations

The integer domain is **−9,007,199,254,740,991 through +9,007,199,254,740,991**, inclusive. This applies to incoming JSON numbers, Go integer inputs, projection of stored integers and integer calculations. Publication validates the same bounds for the integer `value` role of built-in and custom field types. Integer fields reject strings, fractional tokens and exponent notation. `CalculateInteger` supports addition, subtraction, multiplication and exact division. An out-of-range operand or result, zero divisor or non-integral quotient returns validation failure. The integer range is independent of PostgreSQL's wider column capacity.

Before upgrading an installation that accepted the full `bigint` range, inspect integer attributes (including integer roles in JSONB collections) for values outside this interval. Repair them through a deliberate data conversion that preserves the business meaning. Projection of an out-of-range stored integer fails. This affects reads and mutations whose response would include the invalid value. A failed transactional projection rolls back the mutation. Publication does not scan or rewrite every historical integer.

The [metadata compiler](../../mp-backend/internal/core/metadata/value_settings.go) and [record validator](../../mp-backend/internal/core/records/value_constraints.go) decode numeric `min` and `max` settings the same way. A custom type can declare `decimalBound` for an integer `value` role. Both a JSON integer and exact decimal text then define inclusive bounds. Comparisons use exact rational arithmetic, so `"min":"1.01"` makes 2 the first admissible integer. The setting does not change the required input type of the record value.

Within JSON-valued fields, numbers must be finite in the browser's numeric representation, and integer magnitudes must stay in the safe range. Use decimal fields for exact fractional quantities.

The [Go query API](QUERY_API_GO.md) supports stored and virtual scalar ordering, title search and [typed predicates](QUERY_FILTERS_GO.md), including membership in typed relations. Query flags restrict the supported operations. The independent `calculable` flag controls eligibility as an input to [published expressions](CALCULATIONS.md#computed-fields-in-go). No field type implicitly compares formatted decimal strings, orders connection targets, coalesces missing compound roles or adds amounts in different currencies.

## Validation boundary

Publishing a field checks its setting shapes, bounds and interval ordering. The value codec applies representation checks, fixed constraints and unconditional requiredness to the fields submitted. Conditional field rules and calculation programs are evaluated separately on the complete record graph. Presentation, pipeline transitions and file operations have separate owners.

An addressed validation issue carries a stable `code`, an object, the record or draft ID, a logical field, and when applicable a generated attribute, a JSON Pointer relative to the submitted values, and localization parameters. For example, a rejected option at `/stages/1` belongs to the logical field `stages`. Bounds use the declared setting name as their parameter key. Independent fields can report errors together. An error on a hidden record, a permission failure or a storage failure cannot publish those details.

## Browser editor

`GET /api/web/records/{object}/schema` includes `validation.version` and `validation.limits`. [Selected fields and layouts](GO_METADATA.md#editor-layouts) share this contract. The integration schema is independent. A version 1 profile looks like this.

```json
{"version":1,"limits":{
  "integer":{"min":-9007199254740991,"max":9007199254740991},
  "duration":{"min":0,"max":315576000},
  "decimal":{"maxLength":1000},
  "collection":{"maxItems":2048}
}}
```

Use these defaults alongside the published field settings, attribute roles, [field codecs](#factory-types), local rules and options. Count Unicode code points after the specified normalization. For decimal and currency fields `settings.min` and `settings.max` and their error parameters are exact decimal strings. Keep them out of binary floating point. Unknown versions require server validation. Missing input and an explicit null are different commands. Preserve partial text until it can be parsed. A presentation setting such as `presentation.detail=false` may hide an input on a form while still allowing its authorized value in rules. Server restrictions such as `hidden` and field ACLs continue to restrict disclosure.

The browser controls when to show feedback. Check before sending an edit. No per-keystroke requests or reporting of locally rejected values are necessary. Use the following POST operations under `/api/web/records/{object}` when a check needs the server.

| Path | Body | Scope |
| --- | --- | --- |
| `/{id}/validate` | Same as PATCH with `version`, `values` and optional `related` | Proposed edit of a saved graph |
| `/drafts/{id}/validate` | `revision`, `values`, optional `related` and `removeRelated` | Edited inputs in the caller's current creation draft |
| `/drafts/{id}/validate` with `final:true` | Same body, or just `revision` and `final:true` | Whole proposed creation graph including required fields |
| `/{id}/relations/{field}/validate` | [Membership delta](RECORDS.md#atomic-membership-edits) | Combined additions and removals against the saved membership |

A 200 response carries `schemaRevision`, the input `version` or `revision`, and applicable `ruleStates`, `relatedRuleStates`, `preview` and `issues`. Draft responses also carry `relatedRuleStates` entries shaped as `{object,id,ruleStates}` for child nodes even without calculated fields. Bind the response to the submitted snapshot. Discard stale responses. No draft change, file binding, durable job, identity or unique value is reserved by validation. A check cannot predict a concurrent write or the result of a save hook. Use the dedicated task and resource commands for scheduling constraints. The write checks the current state again.

A 400 response may provide [addressed issues](RECORDS.md#errors-and-warnings). When an administrator rule fails and all its inputs are readable, `invalid_when` carries the correction text. If a violation is definite despite an inaccessible input, `invalid_value` identifies only the visible problem field without parameters or causes. Localize this as an invalid value with advice to contact the administrator. An unavailable input needed to decide the result prevents the operation with a permission failure. Keep this distinct from a stale revision (409) or an unavailable service (503). The record HTTP handler logs the operation, current catalog revision, affected field and internal validation code. A generated ID groups failures from one request. A restricted violation retains its actual code in the log. An inaccessible validation input has its own diagnostic. Logs exclude submitted values and private messages.

## Dynamic rules

The [rule compiler](../../mp-backend/internal/core/expressions/rules.go) binds conditions at publication. The repository caches the plan with the accepted catalog. A condition array is a conjunction of [query filter nodes](QUERY_FILTERS_GO.md), including nested groups, typed paths, field references and supported Fx operands. Invalid paths, unsupported comparisons, unknown target objects and duplicate or unknown option keys reject publication with `invalid_condition` on the affected setting. A malformed setting can fail earlier during shape validation.

### Field state on the form

For example, the following instance fields make a reason mandatory when closing a ticket and protect the reference from further editing.

```json
{
  "closed": {"type":"boolean"},
  "reason": {
    "type":"short_text",
    "settings":{"rules":{
      "required":[{"field":"closed","op":"eq","value":true}],
      "visible":[{"field":"closed","op":"eq","value":false}]
    }}
  },
  "reference": {
    "type":"short_text",
    "settings":{"rules":{"editable":[{"field":"closed","op":"eq","value":true}]}}
  }
}
```

A matching condition flips its base flag. An optional field becomes mandatory, a required one becomes optional, an ordinary visible field becomes hidden and an editable field becomes read-only. Visibility affects presentation. A rule can never override a field type restriction, static write protection or an access policy.

Both [record APIs](RECORDS.md#go-record-api) can return a top-level `ruleStates` map alongside `values` on detail GET and the saved record. A private creation draft can also carry it on the root. Use [`relatedRuleStates`](#browser-editor) to match child states by object and UUID. Ordinary HTTP list and query projections skip dynamic rule evaluation. A [live page](LIVE_UPDATES.md#live-pages) can include the available states for requested fields on a card or table row. Clients must treat the map as a read-only hint for the returned revision and must not include it with submitted values.

Task projections that include `status` can also return `ruleStates.status.requiresOutcome: true`, including HTTP lists, task workspace queries and live pages. This lets a client request a missing result when completing the task. The page query checks the readable task type and board settings alongside the task, using their respective row and field permissions. A hidden relationship, setting or outcome cannot supply this hint. The write still validates completion against current settings even if the hint was absent.

An example excerpt for a closed ticket follows.

```json
{
  "ruleStates": {
    "reason":{"required":true,"visible":true},
    "reference":{"editable":false},
    "stage":{"optionKeys":["won","lost"]}
  }
}
```

The server includes only properties with configured conditions. An empty `optionKeys` list means there are no available options. An omitted state can indicate an inaccessible input. Never infer additional privileges from it. The browser may recompute permitted presentation rules locally. The server enforces the final state independently.

### Local updates from the record schema

On each field, `GET /records/{object}/schema` can include `rules.visible`, `rules.required`, `rules.editable` and `optionRules` alongside `settings`. The browser schema can also supply `rules.allowCreateRelation` for the [local link toggle](GO_METADATA.md#manual-creation). Their arrays use the same filter nodes as the definitions. For the ticket above, a fragment of `fields.reason` follows.

```json
{
  "rules":{
    "required":[{"field":"closed","op":"eq","value":true}],
    "visible":[{"field":"closed","op":"eq","value":false}]
  }
}
```

The schema is reusable across rows. Every referenced value and the affected field must be readable across all rows, with all their attributes visible. Relation paths, computed inputs and conditions depending on ownership or group membership remain on the server. Each presentation property is independent. A private entry withholds the entire ordered option list of rules because dropping a single branch could change the winner. Validation messages, validation conditions and candidate filters stay out of this projection.

Builder labels describe the state on a match, using the current unsaved base. Visibility starts at `visible` (default true), requiredness at `required` (default false) and relation creation at the configured permission. Global `hidden` suppresses the field regardless of the visibility rule. A matching edit condition reverses the common write state. `read_only` starts closed and `editable` starts open. `api_only` starts open with an independent channel restriction. Only a genuine integration principal may use that channel. The two mutually exclusive switches serialize one mode, so a contradictory combination is invalid. Generated and calculated fields are always locked. System calculations remain authoritative.

The creation-only mode from earlier installations becomes the boolean condition `{"field":"$persisted","op":"eq","value":true}` in `rules.editable`, combined with any previous conjunction using OR. This operand belongs to edit conditions and describes existence at command entry. The server derives it from the draft or write graph, including for preallocated IDs, empty fields and rows staged in the current transaction. The same condition protects a role key.

The [card rule evaluator](../../mp-frontend/src/workspace/card-rules.ts) shares the [scalar filter compiler](../../mp-frontend/src/workspace/local-filter.ts) with record colors. It evaluates groups, literals, local field references and the creation flag against unsaved input before blur. The [preview hook](../../mp-frontend/src/workspace/useCalculationPreview.ts) keeps the saved editor's input separate from the accepted row and clears it on cancellation or submission. A creation form already owns its local input. Neither form issues a request for local rules.

For conditions the server must evaluate, the browser schema can mark an already readable, writable input with `previewRules: true`. A linked path marks its first relation on this record. The flag identifies no destination field, related path or comparison value. Only edits to such inputs trigger a rule preview. The card reuses the [delayed calculation request](CALCULATIONS.md#live-card-results), even on objects without computed fields. Further input supersedes the request. Reverting to the original value or changing unrelated fields does not launch another rule check. The response must match the current attempt, schema revision and record version or draft revision. Missing or unsupported conditions retain the authorized server hints until a fresh projection arrives. An unknown relation creation result cannot enable a new link target. These preview hints never expand the target list or the editor's write permissions.

For immediate updates, apply these predicates to the current local record, including unsaved edits. Use the original saved row for `persisted` predicates. Compute each flip from the static setting every time. Flipping the previous result on each keystroke would alternate the flag incorrectly. Intersect editability with the server's create or update capability. For missing predicates keep the last applicable server state until a fresh preview arrives. A submission always rechecks the final graph.

### Available options

Use ordered `settings.optionRules` for local or shared choices. Each entry has `conditions`, `optionKeys` and an optional `input` of `current` (default) or `persisted`. The current input includes the proposed changes. The persisted input refers to the previous row and is unavailable for new records. Empty conditions always match. The first matching rule intersects its keys with the active options. Without a match all active options remain available.

```json
{
  "optionRules":[
    {"conditions":[{"field":"closed","op":"eq","value":true}],"optionKeys":["won","lost"]},
    {"conditions":[],"optionKeys":["open"]}
  ]
}
```

For enum fields the repository checks new selections. A controlling field can change without rewriting an existing selection. The scalar codec continues to reject inactive keys on explicit assignment. Free text options remain suggestions.

### Validation and related records

`settings.rules.validation` requires `invalidWhen` and a correction `message`. An affected rule rejects a write when its predicate matches. For a local rule the subject is the proposed row. A relation rule can set `relatedObject` to an allowed target. Each active linked record of that type is one subject for the whole predicate. A right operand such as `{"source":"limit"}` reads the owner. Any matching subject makes the owner field invalid. A missing link is handled by requiredness.

```json
{
  "validation": {
    "relatedObject":"Entry",
    "onEnter":[{"field":"closed","op":"eq","value":true}],
    "invalidWhen":[{"field":"qty","op":"gt","value":{"source":"limit"}}],
    "message":"Reduce the quantity before closing this order."
  }
}
```

An optional `onEnter` limits a related check to a matching gate on creation or restoration and edits to the gate inputs that leave the gate true. For example, closing the order above checks each quantity. Later editing only `limit` can produce a warning. Without a gate, assigning the relation or editing an input of `invalidWhen` on the affected graph triggers the check. Independently, `settings.filters` maps target object keys to condition arrays for candidate selection. Both directions of a newly established link must satisfy the configured filters. Ordinary picker conditions leave existing links in place when an input changes.

A field editor can also configure a single `matchesAllLinks` comparison per target alongside ordinary conditions. Compare a candidate's own identity (`$self`) or a single-valued relation path with **every** identity reached from the current card. Each path uses one concrete target per step. The [installation depth limit](CALCULATIONS.md#relationship-depth) includes the final relation. Only the source can include one collection. The [compiler](../../mp-backend/internal/core/expressions/candidate.go) rejects mismatched final object types. An empty source selection allows any candidate. Different selected identities allow none. After crossing a collection, a selected record missing its final link also rules out every candidate. For example, an empty allocation row does not restrict orders, but a selected item without an order cannot match any order. Missing permissions never count as empty input.

For example, configure an allocation’s item filter as `{"Item":[{"op":"matchesAllLinks","field":"order","value":{"source":"payment.order"}}]}`. To also restrict the payment’s order picker, configure that field independently as `{"Order":[{"op":"matchesAllLinks","field":"$self","value":{"source":"lines.item.order"}}]}`. The second rule is optional. The first path uses two hops. The reverse path uses three, so on a fresh installation set [`MP_EXPRESSION_MAX_HOPS`](../../mp-backend/README.md#environment-variables) to at least `3` before publishing the reverse rule. The [validator](../../mp-backend/internal/postgres/candidate_links.go) follows edits back to affected endpoints and checks retained links against the final graph, including edits made directly to the related records. A mismatch returns `relation_filtered` for correction without clearing the selection.

On new draft nodes, context mismatches appear in the draft projection as field issues for each affected node. Revision updates preserve the inputs for correction. Final writes always revalidate the graph.

For two single relations covered by a composite unique index, the [picker](../../mp-backend/internal/postgres/candidates.go) excludes occupied pairs before counting and paging. It replaces stored rows with submitted edits, includes new siblings, and ignores the open row. The database index arbitrates concurrent writes.

### Validation on partial updates

The [graph validator](../../mp-backend/internal/postgres/rule_validation.go) separates **which checks apply** from **which values they see**. It selects checks from the submitted logical fields, then evaluates them on the proposed graph before commit. Stored inputs omitted from a patch still participate. A rule can fail even if its condition was already true before the operation. Publishing a stricter rule does not force an immediate repair of older records.

| Operation | Blocking checks |
| --- | --- |
| Create a node or restore a record | All applicable requirements and validation rules on that node. |
| Assign a field, including the same empty value | Its current requiredness and applicable validation. |
| Edit an input of a requirement or validation | Recheck the affected rule. Include all branches of its condition, even when two different values both match. |
| Change an unrelated field | Leave existing violations as [detail warnings](RECORDS.md#errors-and-warnings). |
| Submit a partial PATCH to a private creation form | Validate the selected fields and changed links. The remaining fields can be completed before submission. |

The [input tracker](../../mp-backend/internal/postgres/rule_impact.go) follows bound paths, including computed dependencies, and matches the actual linked record. Both endpoints of an edited link participate. For a captured lookup, changing the link can replace the snapshot. Later changes to the captured source value alone do not update it. An independent write to a linked record does not rescan all referencing cards. An old violation on another card can appear as a warning when that card is next read.

Consider these field definitions on `ServiceOrder`. The order can enter `work` or `review` only with a folder name and a balance different from the total. The example uses integer amounts and assumes both amounts are present.

```json
{
  "stage":{"type":"enum","settings":{"options":["queue","work","review"]}},
  "folder":{"type":"short_text","settings":{"rules":{"required":[
    {"field":"stage","op":"oneOf","value":["work","review"]}
  ]}}},
  "total":{"type":"integer"},
  "balance":{"type":"integer","settings":{"rules":{"validation":{
    "invalidWhen":[
      {"field":"stage","op":"oneOf","value":["work","review"]},
      {"field":"balance","op":"eq","value":{"field":"total"}}
    ],
    "message":"Prepayment required"
  }}}}
}
```

An order in `work` when these rules are published can be renamed, moved back to `queue` or repaired one field at a time. Moving to `review` checks both rules. Changing only `balance` checks the payment condition. A folder still missing after payment remains a warning until an edit affects its rule. See the [request, response and retry](RECORDS.md#errors-and-warnings).

Browser and integration commands, direct link changes and imports share the graph checks. A failure rolls back the transaction. Lifecycle operations suppress details about incident records. Each evaluated relation is limited to 500 active members. Beyond that limit a detail read omits the unevaluated hint. A write requiring that check fails without evaluating a partial set. Inaccessible inputs cannot silently become missing values or filtered-out members during validation. An option condition with `input: "persisted"` still uses the original baseline of an existing node, including in an internal preview.

The private draft retains the submitted representation for restoration. For `ruleStates`, [preview](CALCULATIONS.md#private-draft-results) and `$source` the server applies the write codecs to a separate evaluation graph, including pending edits on new related nodes and active creation defaults. For example, `a@EXAMPLE.TEST` compares as `a@example.test`, phone values lose surrounding whitespace and repeated multi-enum keys count once. Clients evaluating the same rules locally should normalize a copy. Incomplete edits elsewhere can remain pending. A successful field preview does not validate the whole graph.

Draft preview overlays proposed nodes and links without writing them. A partial check validates selected fields and changed links, allowing other required fields to remain incomplete until final save. A failed preview leaves the accepted draft revision untouched. Validation issues use `required`, `not_editable`, `option_unavailable`, `relation_filtered`, `invalid_value` or `invalid_when`. The latter carries administrator-authored plain text in `params.message`. Render it as text. Never include a validation predicate or linked input value in an error response.

## Versioned documents

A `rich_text` field has one authoritative JSONB value. Its [record schema](QUERY_API_GO.md#record-schema-for-editors) includes a `document` descriptor with the version, node and mark names and size limits. Use the same `Document` shape in the browser and integration APIs, in an import row or in a field default. An optional field can also be null. A required field needs non-whitespace text or a mention.

```json
{
  "schemaVersion": 1,
  "doc": {
    "type": "doc",
    "content": [
      {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Handover"}]},
      {"type":"paragraph","content":[
        {"type":"text","text":"Review "},
        {"type":"text","text":"today","marks":[{"type":"bold"}]}
      ]}
    ]
  }
}
```

The [value codec](../../mp-backend/internal/core/document/document.go) checks the structure before a record write. Version 1 accepts up to 1,000,000 bytes of compact encoded JSON, 10,000 nodes and 12 node levels including the root. The surrounding request keeps its own transport limits. Every node has a `type`. A container holds ordered `content`. Only a text node carries `text` or `marks`. Undeclared properties, attributes, node types and versions fail validation.

| Node | Children and attributes |
| --- | --- |
| `doc`, `blockquote`, `column` | One or more blocks. Blocks can be paragraphs, headings, quotes, code blocks, horizontal rules, lists, `columns`, `table`, `media` or `youtube`. |
| `columns` | Two, three or four `column` children in reading order. |
| `table` | One or more `tableRow` children with equal cell counts. |
| `tableRow` | One or more `tableCell` or `tableHeader` children. |
| `tableCell`, `tableHeader` | One or more blocks. Optional Tiptap defaults are `colspan: 1`, `rowspan: 1`, `colwidth: null` and `align: null`. |
| `media` | A leaf. Set `attrs.kind` to `image`, `audio` or `video`. Supply exactly one non-null source, either `fileId` from a [staged upload](GO_ATTACHMENTS.md#stage-a-file) or a direct `src` beginning with `https://` under the link URL restrictions below. |
| `youtube` | A leaf. Only `attrs.videoId` is accepted, with exactly 11 ASCII letters, digits, hyphens or underscores. |
| `paragraph`, `heading` | Zero or more text, hard break or mention nodes. A heading requires integer `attrs.level` from 1 through 6. |
| `bulletList`, `orderedList` | One or more `listItem` children. An ordered list can set integer `attrs.start` from 0 through 10,000 and `attrs.type` to `1`, `a`, `A`, `i` or `I` as a string. |
| `taskList` | One or more `taskItem` children. |
| `taskItem`, `listItem` | Begin with a paragraph, followed by optional blocks. A task item requires a boolean `attrs.checked`. |
| `codeBlock` | Unmarked text only. Optional `attrs.language` uses up to 64 ASCII letters, digits or characters from `_+#.-`. |
| `horizontalRule`, `hardBreak` | No children. |
| `mention` | No children. Requires canonical UUID `attrs.id`. Optional `label` and `mentionSuggestionChar` take up to 256 and one Unicode code points respectively. A mention carries display data and triggers no lookup or notification. |
| `text` | Nonempty UTF-8 text. Optional marks are unique by type. |

Text marks are `bold`, `italic`, `strike`, `underline`, `code` and `link`. Inline code must be the only mark on that span. A link requires `attrs.href` of up to 4,096 bytes. Use an HTTP or HTTPS URL with host and without user information, or a local `/records/{Object}/{uuid}` path. Spaces, controls, backslashes and angle brackets are rejected. An optional title takes up to 1,000 Unicode code points. Target can be `_blank` or `_self`, rel can be `noopener noreferrer` or `noopener noreferrer nofollow`, and class may only be null. Record permissions still apply when following a link.

These nodes extend version 1. Upgrade readers before writing new blocks. Plain text, previews and [search](GO_METADATA.md#global-search-fields) visit visible text in column and cell order, including code. File IDs and media URLs contribute no searchable text. Record history keeps the structured value under normal access checks. Historical IDs grant no right to retrieve detached files. Conversion flattens layouts and omits media from Markdown, reporting the round-trip loss while returning the complete original document.

A value saved by an older system can fail the current validation rules. An authorized record read omits that field and returns `invalid_document` as a warning. The original remains in storage. Convert an exported original separately and review any warnings before replacing the value.

### Editor conversion

Send `POST /api/web/documents/convert` with the browser session, trusted Origin, CSRF header and JSON content type. Choose exactly one of `{"markdown":"## Handover\n\nReview **today**"}` or `{"document": ...}` using the value above. The body limit is 1,001,024 bytes. Markdown input and generated Markdown are limited to 131,072 UTF-8 bytes each. A malformed document or unsupported version returns HTTP 400. Exceeding the body limit returns HTTP 413.

The response contains the canonical `document`, editable `markdown`, full plain `text`, a whitespace-normalized `preview` of up to 160 Unicode code points including any ellipsis, and an `issues` array. Use text rendering for both plain forms. The [converter](../../mp-backend/internal/core/document/markdown.go) processes only the supplied value. It never saves records, renders HTML or downloads assets. Integration clients write the canonical value through ordinary record commands.

Markdown covers paragraphs, headings, quotes, horizontal rules, ordered and unordered lists, task lists, hard breaks, inline and fenced code, bold, italics, strikethrough and permitted links. Soft line breaks become spaces. References and punctuation may be normalized. Review `issues` before applying an edit and retain the original when a conversion is lossy.

| Issue | Effect |
| --- | --- |
| `unsupported_html`, `unsupported_table`, `unsupported_image` | Only a text approximation is available. Formatting, table structure or image information can be lost. |
| `unsupported_link`, `unsupported_code_info` | An unsupported destination or code fence annotation was omitted. |
| `mixed_task_list`, `nested_code_marks`, `repeated_mark` | Incompatible list items or marks were normalized. |
| `unsupported_block`, `unsupported_inline` | An unrecognized construct was reduced to text. |
| `markdown_roundtrip_changed` | Re-importing the exported Markdown changes the document. For example, underline, mention identity, link presentation or exact text node boundaries can be lost. The canonical response retains the document. |
| `markdown_too_large` | The generated Markdown exceeded its byte limit. The response has an empty Markdown string and retains the complete document. |

### Offline migration

Run the [offline importer](../../mp-backend/tools/documentimport/main.go) once per source from the Go module directory. Choose a new private directory outside the checkout for each output. The command needs no service or database connection.

```sh
go run ./tools/documentimport -format markdown -input /private/source.md -output /private/archive/entry-1
go run ./tools/documentimport -format rich_text -input /private/source.json -output /private/archive/entry-2
```

Use `rich_text` for a bare legacy Tiptap root and `document` for an already versioned value. The tool creates a directory with mode 0700, refuses to reuse an existing directory and copies the input to `original` byte for byte before conversion. Its `report.json` includes the source format, SHA-256 digest, conversion status and issue codes. Successful conversion produces `document.json` and, within the Markdown limit, `document.md`.

An unsupported legacy tree, malformed source or excessive input size leaves the original and a report with `invalid_rich_text`, `invalid_document`, `invalid_markdown` or `source_too_large`. The command exits unsuccessfully in those cases. Review conversions before importing the canonical JSON through authorized record writes. The archive can contain private record data and must remain protected.
