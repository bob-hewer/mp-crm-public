# Localization

## React application

[The React entry point](../../mp-frontend/src/main.tsx) initializes Lingui with the application catalogs and supplies the translator to the component tree. [Locale selection](../../mp-frontend/src/i18n.ts) walks the browser's preferred languages in order, compares their lowercased base language and falls back to English. For example, `fr-CA, ru-RU` selects Russian.

[Entry preferences](../../mp-frontend/src/entry-preferences.ts) activate the selected locale in Lingui and set the document language. A saved browser choice overrides language detection. After authentication the client reads `locale` from the [shared and personal theme documents](PREFERENCES.md#browser-theme-in-go). The [preference rules](CLIENT_RUNTIME.md#theme-documents) and [browser tests](../../mp-frontend/e2e/auth.spec.ts) distinguish an explicit sign-in from reopening an existing session.

Use stable message IDs and provide text in both [English](../../mp-frontend/resources/i18n/en/app.json) and [Russian](../../mp-frontend/resources/i18n/ru/app.json). Keep user-supplied values separate from the message template. Storybook previews can load additional catalogs for their own controls and sample data, as in the [workspace labels](../../mp-frontend/src/ui/shell/shell-labels.ts). Switching a preview's language must leave account preferences unchanged.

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

The [localization editor](../../mp-frontend/src/workspace/BuilderLocalization.tsx) at `/crm/settings/localization` opens an installation object in the [metadata manager](GO_METADATA.md#browser-object-builder). Its `settings.translations` map accepts `en` and `ru` entries. Each entry supports an optional singular `label`, a `pluralLabel` and a `fields` map from technical field keys to captions. Clearing an override falls back to the original caption. These changes use the object's preview and publication revision. They do not change the bundled Lingui catalogs or enable additional languages.

The object catalog carries visible object captions in `translations` by locale. A readable field in a record schema may separately carry its own `settings.translations` map from locale to string. The object catalog never contains field translations. The [client selectors](../../mp-frontend/src/workspace/schema.ts) apply the current language to a projection of the response, preserving the original values in the query cache. A localized caption cannot identify a permission, an API path, a stored option or a record.
