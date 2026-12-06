# Kanban

A kanban specification maps records into columns using a configured status field and allowed option values. [Query routes](../../app/server/src/mp_crm/api/kanban_routes.py) expose columns, board response and card slices within an authorized scope. The [order repository](../../app/server/src/mp_crm/orm/presentation/order_repository.py) maintains placement and the board revision used for reconciliation.

The [command service](../../app/server/src/mp_crm/presentation/kanban_commands.py) handles creation and movement in the view. A move carries the expected record version, model revision, expected board revision and requested placement. Movement can change stage and position, so it checks relevant policy and pipeline rules. A stale board or record must be reconciled with current state. The client can display optimistic movement and resolve the final server result through its [move queue](../../app/client/src/core/presentation/kanban/move-queue.ts).

Column movement transitions use positions from a visible board. When a board becomes visible, its columns appear in place.

Task boards extend the same record interaction model with task-specific scope, list and capacity rules. See [tasks](TASKS.md).
