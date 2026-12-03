# Localization

Bundled [English](../../app/resources/client/i18n/en) and [Russian](../../app/resources/client/i18n/ru) dictionaries provide factory UI and resource labels. [Client label resolution](../../app/client/src/core/i18n/use-labels.ts) combines authenticated per-locale resource responses with factory fallbacks and stable keys. User language and time zone come from preferences. A domain identifier remains stable when its displayed label changes.

Custom object, field and navigation labels enter through configuration resources. The server validates references and projects the translation resources for the actor. Components use the shared text and formatting helpers for UI strings and values, including messages received from API validation.

When adding an interface string or factory resource label, add the corresponding catalogue entries and exercise the [localization check](../../app/client/scripts/check-interface-localization.mjs).
