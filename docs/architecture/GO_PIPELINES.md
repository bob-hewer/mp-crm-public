# Record pipelines in Go

A record follows one pipeline. An object can offer several graphs that share a fixed-option stage enum. The enum remains available for ordinary [queries](QUERY_API_GO.md), filters and [board grouping](GO_PRESENTATION.md#kanban). Use a transition for a drag between stages, an action button or an integration command. All three use the same [record transaction](RECORDS.md).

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

[Compilation](../../mp-backend/internal/core/pipelines/model.go) binds the graph before publication. User, Role and Group cannot be pipeline objects. Each stage key must identify a distinct active option. A graph contains 2 to 200 stages and 1 to 2000 transitions. Each graph requires exactly one `start` and one `success` stage. It can include at most one `failure` and any number of `normal` stages within the limit. Each stage carries its own `kind`. Reordering stages preserves their roles. An enum default, when present, must match the primary graph’s start. Each directed pair appears once. Self-transitions and moves between terminal stages are invalid. Every stage must be reachable from the start without reopening a card.

An edge with `disabled: true` retains its place, roles, conditions, required fields, effects and process bindings. Its endpoints and references must remain valid. It reserves the pair but cannot make a stage reachable. The diagram and the available actions omit it. Even an administrator cannot follow it. Existing graphs omit this property and keep every configured edge enabled.

Moving into success completes a card. Moving into failure cancels it. Only an explicit edge from a terminal stage into an active stage reopens a card. An optional `roles` list restricts an edge to members of at least one listed role UUID or administrators. Ordinary record, field, relation and credential checks still apply.

### Transition rules

Each transition belongs to one ordered pair of stages in one graph. Use a stage rule for every arrival or departure and a transition rule for a specific route. For example, the following rule requires approval on the work to won route even when stage exit conditions are disabled. The example assumes both workflows have been published for the same object.

```json
{
  "from": "work", "to": "won",
  "conditions": [{"field": "approved", "op": "eq", "value": true}],
  "required": ["amount"],
  "effects": [{"field": "done", "kind": "now"}],
  "automations": [
    {"key": "prepareAmount", "phase": "before"},
    {"key": "sendReceipt", "phase": "after"}
  ]
}
```

The [record writer](../../mp-backend/internal/postgres/kanban_conditions.go) checks the source stage’s enabled `exit`, the transition’s `conditions` and the target stage’s enabled `entry`. All must hold on the same proposed record, including edits, effects, preparation, links and calculations. Each list accepts up to 100 predicates in the [field rule language](FIELD_VALUES_GO.md#dynamic-rules). Use ordinary field rules for checks that must hold on subsequent edits within the same stage.

The writer combines the source stage’s enabled `exitRequired`, the transition’s `required` and the target stage’s enabled `required`. Preview identifies the [missing inputs](GO_PRESENTATION.md#required-fields) once per field. An enabled pipeline transition’s conditions, required fields, roles, effects and automations remain active independently of the [column switches](../../mp-backend/README.md#environment-variables), including `MP_KANBAN_TRANS`.

Effects target distinct writable fields. A `set` effect supplies a non-null `value` in the [field format](FIELD_VALUES_GO.md), using a map of attribute roles for compound fields. A `clear` resets the field. A `now` writes the transaction's UTC evaluation time into a datetime. An `actor` assigns the caller's subject to a single User relation. Only `set` accepts a value. The graph owns the stage assignment.

## Offer several pipelines

A single graph accepts an optional `key` using the enum option key format and an optional `label` of up to 120 characters. The compiled key defaults to `main`. An absent label stays empty in the record schema so each client can supply the localized **Main pipeline** caption. Changing the name preserves the key. A multi-pipeline object uses labels from its selector options, including translations, as the sole source of names.

The original single graph remains the primary one. To add alternatives, retain its effective `key`, move its label into the corresponding selector option, name a second fixed-option enum in `selector` and supply up to 29 `alternatives` in the same `settings.pipeline`. Each alternative has its own key, stages, transitions and optional assignee and limits. It inherits only the stage field and selector. The following setting uses `flow` with options `sales` (the default) and `support`, and the four stage options in the preceding example.

```json
{
  "field": "stage", "selector": "flow", "key": "sales",
  "stages": [{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
  "transitions": [{"from":"new","to":"won"},{"from":"new","to":"lost"}],
  "alternatives": [{
    "key":"support", "wip":10,
    "stages":[{"key":"work","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
    "transitions":[{"from":"work","to":"won"},{"from":"work","to":"lost"},{"from":"lost","to":"work"}]
  }]
}
```

After the first graph exists, **Add pipeline** asks only for the new name and key. It creates the selector when needed, copying the first graph’s existing identity and supplying both default translations for an unnamed graph. The new graph uses the primary start and its configured outcomes with direct edges to each outcome. It has no inherited workflow calls or effects. Open its row in the directory to edit its rules before publishing. Changing a shared stage label or color affects all graphs that use the same option. Keys identify the graphs, independently of display names.

The [record schema](../../mp-backend/internal/postgres/record_schema.go) lists visible choices in `pipelines` with the primary graph first. Each choice includes `key`, `label`, `field`, `start`, `success`, ordered `stages` and, on multi-pipeline objects, `selector`. A graph with a cancellation outcome also includes `failure`. Each graph can also supply its own action captions and `startActions`, the stage keys reachable from the start under the caller’s object-wide action grants. The public key identifies even a single graph. Internally the primary graph retains its original empty visit key, so existing visit history remains continuous when another graph is added. A create form offers the selector even when its layout predates the new field. API clients pass the selected key in the selector field at creation and omit the stage to let the writer assign the matching start. Existing records without a selection follow the primary graph. Include both that key and a null selector when filtering its records. A pipeline cannot be reassigned by editing a saved record. This keeps the applicable rules and visit history unambiguous. Publication checks every stored stage against the selected graph, including archived records.

## Edit a published object's pipeline

The [object builder](../../mp-frontend/src/workspace/Builder.tsx) opens a [Pipelines directory](../../mp-frontend/src/workspace/BuilderPipelines.tsx) listing each graph’s name, API key and counts of stages and transitions. Open a row to edit its graph or use its rename command. The primary graph can be renamed before any alternative exists. Selector options owned by a shared or protected catalog retain the catalog’s editing rules. The [editor](../../mp-frontend/src/workspace/PipelineSettings.tsx) uses the builder's complete draft. Applying a dialog changes this draft only. Save the object through the [metadata manager](GO_METADATA.md) to commit the graph and its enum together against the original revision.

On an empty object, create the field and the graph together or select a fixed enum. The [template](../../mp-frontend/src/workspace/pipeline-stages.ts) supplies start, active, success and failure stages. For an existing enum, choose the start and success from its active options and optionally choose a failure. The enum default preselects the start. For an object with existing data, every card must already have an option in the graph, including cards in the trash. If no suitable field exists, add just the field, publish it, populate the records and then enable the pipeline. [Activation](../../mp-backend/internal/postgres/pipeline_store.go) rejects unmapped values and excess capacity. It never silently advances cards.

The canvas, stage list and transition list edit the same graph. Select a node or arrow to edit it, or use the corresponding list with the keyboard. Connect the right handle of the source to the left handle of the target to draft a transition. A dashed arrow represents reopening. The browser arranges nodes with Dagre and keeps manual positions local to the diagram. Zoom, node positions and viewport changes do not affect the published definition. Both editors use the [shared connection routes](GO_WORKFLOWS.md#connection-routes) so a transition can pass around intervening stages.

For per-user capacity the builder keeps any explicit assignee. When available, it proposes an eligible single User relation named `assignee` or `assign` and uses it for new graphs. These links appear under Relations. A graph without an eligible relation can still have an overall limit.

In **Pipeline settings**, an editor can override the **Complete** and **Cancel** button captions for each graph. The optional `completeLabel` and `cancelLabel` accept up to 120 characters each. The editor offers the cancellation caption only for a graph with a failure stage. Clearing a caption removes the setting and restores the localized default. The captions have no effect on transitions or the text shown after reaching a terminal stage.

Stage names and colors come from enum options. A shared catalog keeps ownership of its option metadata. Stage keys remain stable when labels change. Changing the start also updates an existing enum default. Removing any stage drops its incident transitions and retains its enum option. A draft can temporarily lack a start or success stage. Assign the missing role to another stage and restore reachability before manual or automatic publication. Move any cards still using that stage before publishing the removal. The editor warns about unreachable stages, duplicate edges and missing assignees. The server validates the complete graph, fields and current data.

The [transition dialog](../../mp-frontend/src/workspace/PipelineDialog.tsx) loads the workflow catalog in pages. The picker offers published pipeline workflows whose published object matches the current object. A newer unpublished draft cannot replace the active workflow's identity or target. Stored keys remain visible when the catalog is unavailable. Turning off a pipeline requires confirmation. It drops the graph from the object draft and retains the enum, its keys and the record values.

## Read and transition a card

The [card strip](../../mp-frontend/src/workspace/PipelineStrip.tsx) appears below tags. A draft shows the start of the selected graph and a disabled preview of its initial actions. Changing the selector updates the preview. A draft has no saved row, so no visit log or executable transition exists yet. The preview uses the same role and field checks as the object-wide list of transitions. After creation only the actions returned for the specific record can be invoked.

The [stage field](../../mp-frontend/src/ui/card/CardStages.tsx) takes the earlier nonterminal stages and the current stage in graph order. An allowed return move activates the corresponding earlier arrow. Allowed forward branches share one position, ordered by the graph. Additional moves appear in an overflow menu. The clock opens a paginated log of entry times, exit times and elapsed durations, including repeated visits. Loading older visits and reopening a card leave the graph order unchanged.

The row above the arrows places history on the left and permitted terminal actions on the right. Without a failure stage there is no cancellation action. All controls use the same height. A terminal card shows its status across the strip and any permitted reopening choices. Preview identifies missing inputs for a single form. The form skips fields already filled by the record or transition effects. The [board](../../mp-frontend/src/workspace/board-model.ts) and the strip preview the same command they submit.

The strip checks the record version and schema revision before using the offered moves. A conflict requires a reload. Capacity, entry, exit and field errors remain visible in the command dialog so that the user can correct the input.

The [board](RECORD_VIEWS.md#kanban) shows the destination immediately. When open subtasks block a CRM stage change, the [transition alert](../../mp-frontend/src/workspace/TransitionDialog.tsx) explains `task_open_subtasks` on the board, card and input form. A failed preview stops the write. A refusal at either step restores the card and totals. Close the blocking subtasks and retry to check the current state.

Append these routes to `/api/web/records/{object}/{id}` for a browser session or `/api/v1/records/{object}/{id}` for a scoped API key.

* `GET /pipeline` returns the catalog digest as `modelRevision`, record `version`, graph key `pipeline`, stage `field`, current `stage` and `kind`, `transitions` and `history`. The [reader](../../mp-backend/internal/postgres/pipelines.go) returns the graph key even for a single pipeline. Match it to the record schema and use the schema’s `selector` to determine whether the user can choose a graph at creation. Each transition reports `from`, `to`, its action kind (`move`, `complete`, `cancel` or `reopen`) and the combined `required` keys. Only preview can determine which fields still need values. The list respects current role and row permissions. Input, capacity and version checks still happen on each command.
* `POST /transition-preview` returns the proposed row with its prospective version and rolls back the transaction. When the stage also changes a [linked root task](GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task), preview runs the task checks, including required outcomes and blocking subtasks. This reserves no capacity. Omit the idempotency header.
* `POST /transition` repeats the checks and returns the saved row. For safe retries include an `Idempotency-Key` and reuse that key with the identical command after a lost response.

Both POST operations take the same body. Copy both revisions from the GET response, including when committing after a preview.

```json
{"modelRevision":"<catalog digest>","version":1,"to":"work","values":{"amount":10}}
```

Send ordinary PATCH inputs in `values`, including a new sort rank when moving a card. Use `{}` when no edits are needed. Supplying the stage or any effect target is invalid, even with a null value. On a stale model or record (409), refresh both the card and the available actions. A full board or stage also returns 409. Correct field issues, including `required`, `pipeline_exit`, `pipeline_transition` and `pipeline_entry`, before retrying a rejected proposal.

New cards enter the start stage and pass its enabled entry checks. The record writer rejects a different initial value and rejects direct stage edits on existing cards, including nested and batch commands. The record schema excludes the stage from ordinary updates. A reorder within the current stage can update just the sort field.

## Capacity, history and workflow requests

A pipeline-wide `wip` counts all live cards in start and normal stages. A stage's own `wip` counts live cards in that stage. Either level can also set `perAssignee` against the configured single User relation. Unassigned cards count toward totals only. Omit a limit to leave that dimension unrestricted.

Kanban offers [capacity settings](../../mp-frontend/src/workspace/BoardWip.tsx) for the selected graph when the user can read and update metadata. **Column settings** opens the limits for an active stage. **Configure stage** opens the [stage editor](../../mp-frontend/src/workspace/PipelineDialog.tsx) on the exact stage, including its type, position and limits. The adjacent insertion commands use the selected stage’s graph position. The editor can reuse an active option outside this graph or create one with catalog access. A new stage needs a reachable route. The transition editor proposes an incoming edge from the start for review and keeps existing routes intact. The editor blocks preview while the graph is invalid.

**Configure** lists all transitions of the selected graph, including disabled routes. Add a transition or open one to edit its full details in the same dialog as the object builder. **Allowed transitions** at the foot of a column menu lists possible destinations. Choosing a checked destination disables the route. Choosing it again restores the route. An unconfigured direction creates a new edge. Review and publish graph changes explicitly, together with any board limits in the same draft. Removing a transition in its editor deletes its details after confirmation.

The palette and label belong to the stage option shared across consumers. Catalog edits require a separate grant and travel in `catalogOptions` alongside the full object in one reviewed publication. The field retains its catalog binding. Graph edits affect only the selected pipeline. Reordering [board columns](RECORD_VIEWS.md#object-view-defaults) changes a view preference.

Opening the command verifies the current model revision, the configuration manager’s grant to edit the instance pipeline, and the precise grouping field and stage in the exported object. Changes go through the [metadata publication flow](GO_METADATA.md). Preview uses the complete authored definition. An explicit confirmation submits that same document and checks the resulting revision. A stale revision requires reloading the object. Filtered lane totals never determine admission.

[PostgreSQL](../../mp-backend/internal/postgres/pipeline_store.go) checks the final counts in the serializable write transaction, including cards outside the caller's read scope. Concurrent admissions to the last slot cause a serialization retry. The losing command receives a capacity conflict without any private counts. Checks cover creation, transition, reassignment from either side of a relation and restoration. Publication rejects a graph whose limits are already exceeded or whose existing cards, including archived ones, lack a valid stage.

Activation starts visits for existing live cards. A transition closes the current visit and starts another. Archiving closes a visit, restoration starts a fresh one and permanent deletion removes the visits. Deactivating the pipeline or changing its field closes open visits. The pipeline response includes visits for the current field under the same permissions as [record history](GO_HISTORY.md). Each visit has `stage`, `enteredAt`, optional `exitedAt` and whole `durationSeconds` through exit or the current read. The newest 50 come first. Use `?before=<nextBefore>` for earlier visits.

History is scoped to the current graph and field. The reader needs access to the stage and, when present, the selector in both the current record and its history. Work limits apply independently to each graph, even if the same stage key occurs in both.

Stages and transitions use the shared [column automation phases](GO_WORKFLOWS.md#column-automations). The full transition editor offers **Before saving** and **After saving** for the selected pair. A transition can bind up to 30 distinct process keys across both phases. Existing `hooks` still run after saving. The compiler reads them alongside `automations` and rejects duplicate keys on the same transition. Editing the process selection writes both phases in `automations`. Editing another setting preserves the original representation.

An unavailable binding, a failed preparation or a failed enqueue rolls back the transition. Workers execute queued steps after commit. Preview leaves no visit, placement change or queued work.

## Measure visits across records

Use the [analytics endpoint](GO_PRESENTATION.md) with `pipelineMetric` in place of `measures` and `groupBy`. This example groups by the destination stage for visits that started in March in UTC. Use `kind: "metric"` for one aggregate. Supply the graph key in `pipeline`. A single graph also accepts an omitted key for existing reports. An optional `stage` limits the result to that stage.

```json
{
  "object": "Deal", "kind": "chart",
  "query": {"filterText":"amount > 0"},
  "pipelineMetric": {
    "operation":"stage_duration_avg", "field":"stage", "pipeline":"support",
    "from":"2026-03-01T00:00:00Z", "to":"2026-04-01T00:00:00Z"
  }
}
```

The [reader](../../mp-backend/internal/postgres/presentation_pipeline.go) first intersects the current live record selection, optional `recordId` and filters with the actor's record, field and history grants. It computes coverage and the aggregates in one snapshot over all eligible visits. Optional RFC 3339 bounds with an explicit zone apply to the entry instant, including `from` and excluding `to`. A qualifying visit contributes its entire duration, through exit or the snapshot instant. Every repeat visit contributes separately.

* `transition_count` counts actual transitions as integers. Creation, activation, restoration and reopening do not increment the count.
* `stage_duration_avg` and `stage_duration_total` return seconds as decimal strings. They exclude activation snapshots and visits of unknown origin because the true entry time cannot be established.

The result includes `groups`, `historyAvailable` and `historyComplete`. Each group has one value and either an empty key list or a single stage key. Charts follow the configured stage order and retain previously visited retired stages. These groups have no ordinary record drilldown since a record's current stage can differ from a historical visit. Missing evidence can produce a null value, including a zero transition count in a group with unknown visits. Coverage reports whether there is any recorded history for the selected records and whether all of them are tracked without an unknown baseline in the requested period.

The visit store keeps the graph identity and entry origin with the interval. Upgrading an earlier Go installation through the standard migration marks historical visits of undetermined origin as unknown and keeps them available in the card log. [Legacy restoration](GO_LEGACY_IMPORT.md) uses the archived event source and transition identity when present. It binds old stage and pipeline UUIDs to the destination keys before converting widgets. A chart groups by stage and a scalar widget returns the ungrouped result, matching the original widget behavior.
