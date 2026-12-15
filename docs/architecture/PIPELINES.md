# Pipelines

A pipeline controls the stage of a record through one fixed-option enum. The [pipeline contract](GO_PIPELINES.md) specifies how to configure the graph, guard a transition, bind effects, limit work in progress and read visit history. The [compiler](../../mp-backend/internal/core/pipelines/model.go) validates the graph during metadata publication. Activation also checks existing cards against stage options and capacity.

## Moving a card

1. Read [the current stage and permitted transitions](GO_PIPELINES.md#read-and-transition-a-card) using the same actor that will submit the command. Keep the returned `modelRevision` and record `version` together.
2. Collect the requested inputs for the selected edge and destination. Use the transition preview to evaluate the proposal. A successful preview does not reserve a place in a stage.
3. Submit the transition with those two revisions. The [record transaction](TRANSACTIONS.md) checks permissions, validations and [capacity](GO_PIPELINES.md#capacity-history-and-workflow-requests) again. Refresh the card and actions after a conflict.

A [board](GO_PRESENTATION.md#kanban) grouped by the stage uses this same command. An ordinary rank edit can reorder a card within its stage. A move across stages can include a rank change in the transition's input. Direct stage edits on an existing card are rejected, including in a related node or a batch.
