# Localization

## React application

[The React entry point](../../mp-frontend/src/main.tsx) initializes Lingui with the application catalogs and supplies the translator to the component tree. [Locale selection](../../mp-frontend/src/i18n.ts) walks the browser's preferred languages in order, compares their lowercased base language and falls back to English. For example, `fr-CA, ru-RU` selects Russian. [The profile tests](../../mp-frontend/src/Home.test.tsx) cover regional tags and fallback.

[Entry preferences](../../mp-frontend/src/entry-preferences.ts) activate the selected locale in Lingui and set the document language. A saved browser choice overrides language detection. After authentication the client reads `locale` from the [shared and personal theme documents](PREFERENCES.md#browser-theme-in-go). The [preference rules](CLIENT_RUNTIME.md#theme-documents) and [browser tests](../../mp-frontend/e2e/auth.spec.ts) distinguish an explicit sign-in from reopening an existing session.

Use stable message IDs and provide text in both [English](../../mp-frontend/resources/i18n/en/app.json) and [Russian](../../mp-frontend/resources/i18n/ru/app.json). Keep user-supplied values separate from the message template. Storybook previews can load additional catalogs for their own controls and sample data, as in the [workspace labels](../../mp-frontend/src/ui/shell/shell-labels.ts). Switching a preview's language must leave account preferences unchanged.

## Data for CRM screens

| Source | Rendering contract |
| --- | --- |
| [Object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) and [field schema](QUERY_API_GO.md#record-schema-for-editors) | Use the returned caption where available. Fall back to an authorized technical key. Keep object and field keys stable across language changes. |
| [Enum options](OPTIONS.md) | Store the key. Display the option label if available. A caption need not be unique. |
| [Expression arguments](QUERY_API_GO.md#discover-functions-for-an-expression-editor) | Resolve `hintKey` such as `expression.ROUND.places` in the application catalog. Preserve function names, syntax and argument order. |
| [Validation issues](FIELD_VALUES_GO.md#browser-editor) | Localize the code using permitted parameters. Preserve exact decimal strings. Render the administrator's correction for `invalid_when` as plain text. For `invalid_value` use a generic message that advises contacting the administrator. |

Translating installation-specific labels is separate from selecting the interface language. Keep singular and plural resource labels distinct when introducing them. A localized caption cannot identify a permission, an API path, a stored option or a record.
