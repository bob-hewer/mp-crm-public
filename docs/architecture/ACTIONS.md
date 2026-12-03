# Actions

A [workflow action](../../app/server/src/mp_crm/core/workflows/actions.py) is a published workflow entry with an object key, display settings and an invocation scope. Object-wide actions are shared across list, kanban and calendar views. Record actions are shared across full and compact cards and dialogs. Selection actions are available with a bulk selection. The action mode determines whether eligible actions appear as a button, an API entry or both.

The [invocation routes](../../app/server/src/mp_crm/api/workflow_action_routes.py) accept action input and context and call the workflow action service. Actions can bind the current record or a selected scope and may request typed input before invoking a workflow. Only appropriately authorized actions enter the API catalogue.

Older authored input with surface-specific placements is normalized to semantic scope on load. When adding an action surface, build on the catalogue and its required context. The [workflow definition](WORKFLOWS.md) owns the action's process and [execution](WORKFLOW_EXECUTION.md) owns the run.
