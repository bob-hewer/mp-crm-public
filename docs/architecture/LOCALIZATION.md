# Localization

## React application

[The React entry point](../../mp-frontend/src/main.tsx) creates the Lingui instance, sets the document language and supplies the translator to the component tree. [Locale selection](../../mp-frontend/src/i18n.ts) walks the browser's preferred languages in order, compares their lowercased base language and falls back to English. For example, `fr-CA, ru-RU` selects Russian. [The workspace tests](../../mp-frontend/src/Home.test.tsx) cover regional tags and fallback.

Use stable message IDs and provide text in both [English](../../mp-frontend/resources/i18n/en/app.json) and [Russian](../../mp-frontend/resources/i18n/ru/app.json). Keep user-supplied values separate from the message template. The application's initial language comes from the browser. The [theme API](PREFERENCES.md#browser-theme-in-go) has no language preference contract.

## Data for CRM screens

| Source | Rendering contract |
| --- | --- |
| [Object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) and [field schema](QUERY_API_GO.md#record-schema-for-editors) | Use the returned caption where available. Fall back to an authorized technical key. Keep object and field keys stable across language changes. |
| [Enum options](OPTIONS.md) | Store the key. Display the option label if available. A caption need not be unique. |
| [Expression arguments](QUERY_API_GO.md#discover-functions-for-an-expression-editor) | Resolve `hintKey` such as `expression.ROUND.places` in the application catalog. Preserve function names, syntax and argument order. |
| [Validation issues](FIELD_VALUES_GO.md#browser-editor) | Localize the code using permitted parameters. Preserve exact decimal strings. Render the administrator's correction for `invalid_when` as plain text. For `invalid_value` use a generic message that advises contacting the administrator. |

Account-level locale selection and management of translated installation labels are separate UI work. Keep singular and plural resource labels distinct when introducing them. A localized caption cannot identify a permission, an API path, a stored option or a record.
