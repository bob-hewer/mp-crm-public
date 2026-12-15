# Record pipelines in Go

A pipeline controls the values of one fixed-option enum on a record object. The enum remains available for ordinary [queries](QUERY_API_GO.md), filters and [board grouping](GO_PRESENTATION.md#kanban). Use a transition for a drag between stages, an action button or an integration command. All three use the same [record transaction](RECORDS.md).

## Define the graph

Set `settings.pipeline` in the [object definition](GO_METADATA.md). This example assumes a writable enum `stage` with options `new`, `work`, `won` and `lost`, a single relation `owner` targeting User, a numeric `amount`, boolean `approved`, datetime `done` and text `reason`.

```json
{
  "field": "stage",
  "assignee": "owner",
  "wip": 10,
  "perAssignee": 2,
  "stages": [
    {"key":"new","kind":"start"},
    {"key":"work","kind":"normal","wip":4,"perAssignee":1,
     "entry":[{"field":"amount","op":"gt","value":0}],
     "exit":[{"field":"approved","op":"eq","value":true}]},
    {"key":"won","kind":"success"},
    {"key":"lost","kind":"failure","required":["reason"]}
  ],
  "transitions": [
    {"from":"new","to":"work","required":["amount"],
     "effects":[{"field":"owner","kind":"actor"}]},
    {"from":"new","to":"lost","effects":[{"field":"reason","kind":"set","value":"unqualified"}]},
    {"from":"work","to":"won","effects":[{"field":"done","kind":"now"}]},
    {"from":"work","to":"lost"},
    {"from":"won","to":"new","effects":[{"field":"done","kind":"clear"}]},
    {"from":"lost","to":"new"}
  ]
}
```

[Compilation](../../mp-backend/internal/core/pipelines/model.go) binds the graph before publication. User, Role and Group cannot be pipeline objects. Each stage key must identify a distinct active option. The graph has exactly one start, one success and one failure stage and can include normal stages. The default, if configured, must match the start. Each directed pair appears once. Self-transitions and moves between terminal stages are invalid. Every stage must be reachable from the start without reopening a card.

Moving into success completes a card. Moving into failure cancels it. Only an explicit edge from a terminal stage into an active stage reopens a card. An optional `roles` list restricts an edge to members of at least one listed role UUID or administrators. Ordinary record, field, relation and credential checks still apply.

The target stage and the chosen edge can each require fields. The writer checks their union on arrival. It evaluates the source's `exit` and target's `entry` predicates against the same proposed record, including edits, effects, links and calculations. Predicates use the [field rule language](FIELD_VALUES_GO.md#dynamic-rules). Use ordinary field rules for conditions that must hold on subsequent edits within the same stage.

Effects target distinct writable fields. A `set` effect supplies a non-null `value` in the [field format](FIELD_VALUES_GO.md), using a map of attribute roles for compound fields. A `clear` resets the field. A `now` writes the transaction's UTC evaluation time into a datetime. An `actor` assigns the caller's subject to a single User relation. Only `set` accepts a value. The graph owns the stage assignment.

## Edit a published object's pipeline

The [object builder](../../mp-frontend/src/workspace/Builder.tsx) opens the Pipeline tab when the authored object permits changes to `settings.pipeline`. The [editor](../../mp-frontend/src/workspace/PipelineSettings.tsx) uses the builder's complete draft. Applying a dialog changes this draft only. Review and publish the object through the [metadata manager](GO_METADATA.md) to commit the graph and its enum together against the reviewed revision.

On an empty object, create the field and the graph together or select a fixed enum. For an object with existing data, every card must already have an option in the graph, including cards in the trash. If no suitable field exists, add just the field, publish it, populate the records and then enable the pipeline. [Activation](../../mp-backend/internal/postgres/pipeline_store.go) rejects unmapped values and excess capacity. It never silently advances cards.

The canvas, stage list and transition list edit the same graph. Select a node or arrow to edit it, or use the corresponding list with the keyboard. Connect the right handle of the source to the left handle of the target to draft a transition. A dashed arrow represents reopening. The browser arranges nodes with Dagre and keeps manual positions local to the diagram. Zoom, node positions and viewport changes do not affect the published definition.

Stage names and colors come from enum options. A shared catalog keeps ownership of its option metadata. Stage keys remain stable when labels change. Changing the start also updates an existing enum default. Removing a normal stage drops its incident transitions and retains its enum option. Move any cards still using that stage before publishing the removal. The editor warns about unreachable stages, duplicate edges and missing assignees. The server validates the complete graph, fields and current data.

The [transition dialog](../../mp-frontend/src/workspace/PipelineDialog.tsx) loads the workflow catalog in pages. The picker offers published pipeline workflows whose published object matches the current object. A newer unpublished draft cannot replace the active workflow's identity or target. Stored keys remain visible when the catalog is unavailable. Turning off a pipeline requires confirmation. It drops the graph from the object draft and retains the enum, its keys and the record values.

## Read and transition a card

The [card strip](../../mp-frontend/src/workspace/PipelineStrip.tsx) shows past visits in their most recent positions, the current stage and permitted moves. Branches leaving the current stage share one position. A previously visited destination is actionable only if the server still offers the edge. Additional moves appear in an overflow menu. The clock opens a paginated log of entry times, exit times and elapsed durations, including repeated visits. Success and failure actions have separate buttons. A terminal card shows its status and any permitted reopening choices. Required inputs open in a form before preview. The [board](../../mp-frontend/src/workspace/board-model.ts) and the strip preview the same command they submit.

The strip checks the record version and schema revision before using the offered moves. A conflict requires a reload. Capacity, entry, exit and field errors remain visible in the command dialog so that the user can correct the input.

Append these routes to `/api/web/records/{object}/{id}` for a browser session or `/api/v1/records/{object}/{id}` for a scoped API key.

* `GET /pipeline` returns the catalog digest as `modelRevision`, record `version`, stage `field`, current `stage` and `kind`, `transitions` and `history`. Each transition reports `from`, `to`, its action kind (`move`, `complete`, `cancel` or `reopen`) and any `required` fields. The list respects current role and row permissions. Input, capacity and version checks still happen on each command.
* `POST /transition-preview` returns the proposed row with its prospective version and rolls back the transaction. This reserves no capacity. Omit the idempotency header.
* `POST /transition` repeats the checks and returns the saved row. For safe retries include an `Idempotency-Key` and reuse that key with the identical command after a lost response.

Both POST operations take the same body. Copy both revisions from the GET response, including when committing after a preview.

```json
{"modelRevision":"<catalog digest>","version":1,"to":"work","values":{"amount":10}}
```

Send ordinary PATCH inputs in `values`, including a new sort rank when moving a card. Use `{}` when no edits are needed. Supplying the stage or any effect target is invalid, even with a null value. On a stale model or record (409), refresh both the card and the available actions. A full board or stage also returns 409. Correct field issues, including `required`, `pipeline_exit` and `pipeline_entry`, before retrying a rejected proposal.

New cards enter the start stage and pass its entry checks. The record writer rejects a different initial value and rejects direct stage edits on existing cards, including nested and batch commands. The record schema excludes the stage from ordinary updates. A reorder within the current stage can update just the sort field.

## Capacity, history and workflow requests

A pipeline-wide `wip` counts all live cards in start and normal stages. A stage's own `wip` counts live cards in that stage. Either level can also set `perAssignee` against the configured single User relation. Unassigned cards count toward totals only. Omit a limit to leave that dimension unrestricted.

Kanban offers [board and column limits](../../mp-frontend/src/workspace/BoardWip.tsx) when grouping by a read-only enum and the user can read and publish metadata. Opening the command verifies the current model revision, the configuration manager’s grant to edit the instance pipeline, and the precise grouping field and stage in the exported object. Changes go through the [metadata publication flow](GO_METADATA.md). Preview uses the complete authored definition with only the selected limits changed. An explicit confirmation submits that same document and checks the resulting revision. A stale revision requires reloading the object. Filtered lane totals never determine admission.

[PostgreSQL](../../mp-backend/internal/postgres/pipeline_store.go) checks the final counts in the serializable write transaction, including cards outside the caller's read scope. Concurrent admissions to the last slot cause a serialization retry. The losing command receives a capacity conflict without any private counts. Checks cover creation, transition, reassignment from either side of a relation and restoration. Publication rejects a graph whose limits are already exceeded or whose existing cards, including archived ones, lack a valid stage.

Activation starts visits for existing live cards. A transition closes the current visit and starts another. Archiving closes a visit, restoration starts a fresh one and permanent deletion removes the visits. Deactivating the pipeline or changing its field closes open visits. The pipeline response includes visits for the current field under the same permissions as [record history](GO_HISTORY.md). Each visit has `stage`, `enteredAt`, optional `exitedAt` and whole `durationSeconds` through exit or the current read. The newest 50 come first. Use `?before=<nextBefore>` for earlier visits.

An edge can list unique process keys in `hooks`. Publish each for the same object with the pipeline trigger enabled. A transition enqueues the pinned workflow run and first step with the record ID, source and destination stages inside the same transaction. An unavailable binding or a failed enqueue rolls back the transition. Workers execute the steps after commit, keeping network operations outside the write transaction.
