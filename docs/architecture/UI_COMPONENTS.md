# UI Components

[Application styles](../../app/client/src/styles) define the theme foundation, field controls and specialized record and presentation surfaces. Nuxt UI supplies base controls, while [shared components](../../app/client/src/core/ui) own application-level behavior such as record picking, confirmation, option pills, icon resolution and focus handling.

Record editors render through field handlers in [client fields](../../app/client/src/core/fields). A field's semantic display, editor, formatting and interaction belong to its handler and shared surfaces. This preserves equivalent editing behavior across forms, table cells and cards.

New views should reuse the application components and theme values and localize user-visible strings. Browser scenarios verify keyboard and pointer interactions, responsive presentation and editing geometry. See [testing](../TESTING.md#user-interface-testing).
