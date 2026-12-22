# Pipelines

A pipeline controls the stage of a record through one fixed-option enum. The [pipeline contract](GO_PIPELINES.md) specifies how to configure the graph, guard a transition, bind effects, limit work in progress and read visit history. The [compiler](../../mp-backend/internal/core/pipelines/model.go) validates the graph during metadata publication. Activation also checks existing cards against stage options and capacity.

## Moving a card

1. Read [the current stage and permitted transitions](GO_PIPELINES.md#read-and-transition-a-card) using the same actor that will submit the command. Keep the returned `modelRevision` and record `version` together.
2. Preview the [transition rules](GO_PIPELINES.md#transition-rules) against the proposed values. Supply [missing required fields](GO_PRESENTATION.md#required-fields) for the source stage, route and destination together and preview the revised proposal. If the change would complete a [linked root task](GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task), address any missing result or blocking subtasks on the task before retrying. A successful preview does not reserve a place in a stage.
3. Submit the transition with those two revisions. The [record transaction](TRANSACTIONS.md) checks permissions, validations and [capacity](GO_PIPELINES.md#capacity-history-and-workflow-requests) again. Refresh the card and actions after a conflict.

A [board](GO_PRESENTATION.md#kanban) grouped by the stage uses this same command. An ordinary rank edit can reorder a card within its stage. A move across stages can include a rank change in the transition's input. Direct stage edits on an existing card are rejected, including in a related node or a batch.
