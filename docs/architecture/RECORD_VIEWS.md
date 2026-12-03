# Record Views

A [record workspace](../../app/client/src/core/records/views/RecordWorkspace.vue) owns current object context, criteria and view selection. Table, kanban and calendar have different data projections and edit capabilities. Published metadata declares available presentations, and [preferences](PREFERENCES.md) hold permitted personal overrides.

Views share navigation, search, filters, visible field selection, action catalogues and record opening. The [presentation adapter](../../app/client/src/core/presentation/presentations-api.ts) requests the projection required by each surface and uses query invalidation to maintain consistency. Related widgets contribute additional record scope without introducing a second record model.

Keep view-only settings separate from command validation. [Tables](TABLES.md), [kanban](KANBAN.md) and [calendars](CALENDAR.md) describe their specific contracts.
