# UI Components

[Application styles](../../app/client/src/styles) define the theme foundation, field controls and specialized record and presentation surfaces. Nuxt UI supplies base controls, while [shared components](../../app/client/src/core/ui) own application-level behavior such as record picking, confirmation, option pills, icon resolution and focus handling.

Record editors render through field handlers in [client fields](../../app/client/src/core/fields). A field's semantic display, editor, formatting and interaction belong to its handler and shared surfaces. This preserves equivalent editing behavior across forms, table cells and cards.

New views should reuse the application components and theme values and localize user-visible strings. Browser scenarios verify keyboard and pointer interactions, responsive presentation and editing geometry. See [testing](../TESTING.md#user-interface-testing).

## Pointer drag

[The shared pointer adapter](../../app/client/src/core/ui/use-pointer-drag.ts) uses dnd-kit's DOM pointer sensor for table columns, sidebar navigation, task rows and list navigation, Gantt deadline markers, ordinary and task kanban boards, layout settings, and record card layout authoring. A document has one pending or active gesture across these surfaces. The sensor owns pointer identity, activation and captured movement. The adapter ends the session on release, cancellation, capture loss, blur, Escape, document hiding or source disposal. A surface whose preview redraws a dragged item keeps the sensor attached to its root. Mobile kanban cards permit a quick swipe and start a drag only when movement follows a stationary hold. Each surface supplies its own preview, destination rules, keyboard controls and commit.

Export columns and enum options use [dnd-kit's sortable lists](../../app/client/src/core/ui/use-sortable-list.ts) with the same pointer sensor. Sortable handles collisions, in-drag ordering, feedback and autoscroll. The application stores the new order after an accepted release inside the list. Cancellation restores the original order, and the editor keeps aliases and option drafts associated with their row identifiers. Keyboard movement uses the same order update as a pointer drop.

The Gantt deadline marker belongs to CRM and only saves a shift released within the timeline plot. VueGantt owns the chart's bar, resize and dependency gestures. FullCalendar owns its event and resource interactions. Native file drops remain at the browser boundary.
