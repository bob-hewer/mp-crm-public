# UI Components

[Application styles](../../app/client/src/styles) define the theme foundation, field controls and specialized record and presentation surfaces. Nuxt UI supplies base controls, while [shared components](../../app/client/src/core/ui) own application-level behavior such as record picking, confirmation, option pills, icon resolution and focus handling.

Record editors render through field handlers in [client fields](../../app/client/src/core/fields). A field's semantic display, editor, formatting and interaction belong to its handler and shared surfaces. This preserves equivalent editing behavior across forms, table cells and cards.

New views should reuse the application components and theme values and localize user-visible strings. Browser scenarios verify keyboard and pointer interactions, responsive presentation and editing geometry. See [testing](../TESTING.md#user-interface-testing).

## Pointer drag

[The shared pointer adapter](../../app/client/src/core/ui/use-pointer-drag.ts) uses dnd-kit's DOM pointer sensor for table columns and sidebar navigation. A document has one pending or active gesture across these surfaces. The sensor owns pointer identity, activation and captured movement. The adapter ends the session on release, cancellation, capture loss, blur, Escape or source disposal. Each surface supplies its own preview, destination rules, keyboard controls and commit.
