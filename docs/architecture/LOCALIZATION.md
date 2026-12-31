# Localization

## React application

[The React entry point](../../mp-frontend/src/main.tsx) initializes Lingui with the application catalogs and supplies the translator to the component tree. [Locale selection](../../mp-frontend/src/i18n.ts) walks the browser's preferred languages in order, compares their lowercased base language and falls back to English. For example, `fr-CA, ru-RU` selects Russian.

[Entry preferences](../../mp-frontend/src/entry-preferences.ts) activate the selected locale in Lingui and set the document language. A saved browser choice overrides language detection. After authentication the client reads `locale` from the [shared and personal theme documents](PREFERENCES.md#browser-theme-in-go). The [preference rules](CLIENT_RUNTIME.md#theme-documents) and [browser tests](../../mp-frontend/e2e/auth.spec.ts) distinguish an explicit sign-in from reopening an existing session.

Use stable message IDs and provide text in both [English](../../mp-frontend/resources/i18n/en/app.json) and [Russian](../../mp-frontend/resources/i18n/ru/app.json). Keep user-supplied values separate from the message template. Storybook previews can load additional catalogs for their own controls and sample data, as in the [workspace labels](../../mp-frontend/src/ui/shell/shell-labels.ts). Switching a preview's language must leave account preferences unchanged.

Shared UI components resolve their local keys through [component labels](../../mp-frontend/src/ui/component-labels.ts). A component catalog uses its filename as a namespace. Application catalogs keep their original IDs. When dictionaries overlap, the last source supplies both the default and the ID used for installation overrides. Mounted controls subscribe to the catalog revision. Cached formatters read the current overrides on every call, including after logout or reset. Keep the original captions available for the translation editor and for recognizing persisted defaults. A matching technical key alone does not turn a custom field into a system field.

## Data for CRM screens

| Source | Rendering contract |
| --- | --- |
| [Object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) and [field schema](QUERY_API_GO.md#record-schema-for-editors) | Use the returned caption where available. Fall back to an authorized technical key. Keep object and field keys stable across language changes. |
| [Enum options](OPTIONS.md) | Store the key. Display the option label if available. A caption need not be unique. |
| [Expression arguments](QUERY_API_GO.md#discover-functions-for-an-expression-editor) | Resolve `hintKey` such as `expression.ROUND.places` in the application catalog. Preserve function names, syntax and argument order. |
| [Validation issues](FIELD_VALUES_GO.md#browser-editor) | Localize the code using permitted parameters. Preserve exact decimal strings. Render the administrator's correction for `invalid_when` as plain text. For `invalid_value` use a generic message that advises contacting the administrator. |

The [schema adapter](../../mp-frontend/src/workspace/schema.ts) prefers installation translations and explicit labels. When absent, it supplies localized captions for known identity, planning and task fields, audit fields on any object and supported factory options. The [object manager](../../mp-frontend/src/workspace/builder-model.ts) uses the same fallback for display and keeps the original keys and labels in the editable definition. Unknown keys remain visible.

The [field formatter](../../mp-frontend/src/workspace/field-display.ts) recognizes dates and instants by the CRM component or type and by the single scalar attribute of a calculated or system field. It formats instants in the selected workspace time zone and preserves civil dates. History compares the original values before formatting them so changes within one displayed minute still appear. Analytics group captions use the formatter while drilldown keeps the original query. Timestamp-shaped strings in text fields remain text.

Event times in history, stage transitions, notifications and trash, invitation expiry and integration creation or revocation all follow the account's [resolved time zone](../../mp-frontend/src/workspace/preferences.ts). Local formatting preserves the precision each screen needs.

## Installation captions

The [object manager](../../mp-frontend/src/workspace/builder-model.ts) resolves object and field captions in the active locale for both read-only and editable views. It uses the same plural caption as navigation. An explicit translation takes precedence over a conventional caption for a system field. Editing a localized value retains the base caption and other locales. When creating the initial title in Russian, the builder derives the English base caption from its key and stores the Russian caption as a field translation. Generated schedule fields also retain both languages.

The [localization editor](../../mp-frontend/src/workspace/BuilderLocalization.tsx) uses the shared theme locale (English if absent). Search covers message IDs, section-qualified local keys and text across sections. Edits and individual resets stay local until Save. Cancel discards the whole draft. A rejected publication retains the draft and its original revision.

Installation objects keep singular and plural captions and field labels in `settings.translations` by locale. Factory captions reuse the message IDs resolved by [the schema adapter](../../mp-frontend/src/workspace/schema.ts). Shared IDs affect every alias. Option labels managed by catalog owners remain in their lists. The [inventory](../../mp-frontend/src/workspace/translation-editor.ts) uses Lingui IDs and prefixes other JSON keys with their file stem. After changing IDs or placeholders run `go generate ./internal/core/messages` in `mp-backend` to refresh server validation signatures. The authenticated theme snapshot includes installation message overrides separately from editable preferences. The browser refreshes the snapshot after language publication and restores factory messages on sign-out. The Lingui adapter resolves published patterns through the portable message formatter using the same catalog as the editor. This preserves exact decimal values and references between interface and component messages. Retired keys stay stored but inactive. The User.userType section translates option labels without changing the stored account types. Separate component catalogs use the locale-specific lookup in [i18n.ts](../../mp-frontend/src/i18n.ts) when adapting their own keys.

The object catalog carries visible object captions in `translations` by locale. A readable field in a record schema may separately carry its own `settings.translations` map from locale to string. The object catalog never contains field translations. The [client selectors](../../mp-frontend/src/workspace/schema.ts) apply the current language to a projection of the response, preserving the original values in the query cache. A localized caption cannot identify a permission, an API path, a stored option or a record.

### Field and option captions

The editor groups visible factory options by object and field. Task status, stage outcome, recurrence, performer workload and resource kinds use the same option keys in the editor and in record schemas. The three presence choices share the planning catalog. Audit labels share the identity catalog. Available field types group the builder label and explanation with the component example and description. A new type uses the same group when its catalog keys follow these conventions. A new factory option family needs a mapping in `factoryOptionKey`. Localized text never changes a stored selection key.

The P1 checks in [translation-editor.test.ts](../../mp-frontend/src/workspace/translation-editor.test.ts) cover grouping, option identity and caption projection. [Browser checks](../../mp-frontend/e2e/workspace-builder-board.spec.ts) exercise search and focus across option and type sections.

The entry editor checks public messages against the same restricted graph used at sign-in. Run `go generate ./internal/core/messages` from `mp-backend` after changing entry keys or catalog signatures. The generator writes the client entry key manifest and Go parameter signatures. Publication checks public references again, including nested links. Currency names and relative-day labels are installation messages. Number formatting, currency symbols and calendar formatting retain locale conventions.

## Portable messages

[Go messages](../../mp-backend/internal/core/messages/messages.go) and the
[client formatter](../../mp-frontend/src/message-ref.ts) share the
[same examples](../../mp-frontend/resources/message-ref-cases.json).
Use a message reference for composed feedback. Existing Lingui IDs and simple
named arguments remain usable. The portable syntax is a restricted subset
with explicit links and number forms. It does not evaluate ICU expressions.

```json
{
  "key": "relatedIssue",
  "params": {
    "field": {"kind": "label", "target": {"scope": "record", "objectKey": "Order", "path": ["amount"]}},
    "reason": {"kind": "message", "key": "max", "params": {"max": "100.00"}}
  }
}
```

The owner selects the factory dictionary for the current UI language (Russian
for ru or ru-* and English otherwise), plus an optional applied dictionary
for that reader. Before login, use only the [public overrides](../../mp-backend/internal/core/messages/entry.go)
returned for the entry screen. Without overrides, supply only the factory.
Every nested lookup uses this same context and prefers the applied entry.
The formatter makes no requests and caches no user data. A target has a
scope, a path of technical keys and optional objectKey and id. Its resolver
may use only already permitted metadata. An unavailable caption renders as
an em dash unless the resolver supplies a generic translation. In
[field feedback](../../mp-frontend/src/ui/feedback/messages.ts), resolve
the current field only for the same record through the visible schema.
The [editor](../../mp-frontend/src/ui/field-edit.tsx) retains rejected
issues for each record session and resolves the current caption on render.
The [personal diagnostic snapshot](CLIENT_RUNTIME.md) preserves
the explanation already given to its recipient. Only the authorized captions
and public arguments for that occurrence may survive reload. Apply the reader’s
current grants when requesting any new server report. The import worker's internal row error retains the
wrapped cause. Never expose that diagnostic directly.

- `{name}` inserts a scalar, explicit message, label or flat list of those
  atoms. Pass decimals as strings. Booleans use true and false, null uses
  an em dash. Each list item may be a message with its own list arguments.
  A list directly inside a list is invalid.
- Empty lists render empty and singletons render alone. A pair uses only
  `crm.listPair`. Longer lists use `crm.listSeparator` between items and
  `crm.listLast` before the final item. Preserve spaces around each
  connector when editing it. English defaults to “and” with an Oxford
  comma for three or more entries. Russian uses “и” without the final comma.
- `{@other.key}` links to a parameter-free translation. Only trusted
  catalogue patterns are scanned. Double braces in examples, pipes, mail
  addresses, backslashes and all substituted strings remain literal.
- `{n|one|few|many|other}` chooses one of four literal forms. English uses
  one for integer ±1. Russian follows the last digit except for 11–14.
  A decimal string with a fractional part selects other even for 1.00.
- Call `validateCatalog` or `ValidateCatalog` with the factory and proposed
  overrides before publication. Errors by key identify parameter changes,
  invalid links, cycles, malformed plurals and size limits. Keep unsaved
  text available for correction. Publication reserves one scalar argument
  per distinct parameter name when checking the catalog.

The [client decoder](../../mp-frontend/src/message-ref-schema.ts) checks
incoming references before presentation. Each message allows 32 named
parameters and each path or list 32 items. Strings, including keys, path
segments and rendered results, may contain up to 16,384 UTF-8 bytes.
The root counts as level one of eight. Each nested message, catalog link
or inserted connector uses the next level.

One render allows 256 visits across the entire tree. Count each message,
each substitution, number form or link token and each atom once. Resolve
each named argument once, even if unused. Each inserted separator is
a message, including any links in its translation. For example, four
32-item lists with one placeholder each need 257 visits (one root, four
tokens, 128 atoms and 124 separators). Invalid input, missing keys,
resolver failures and exceeded limits return an em dash. The caller keeps
the original operation code and causes.
