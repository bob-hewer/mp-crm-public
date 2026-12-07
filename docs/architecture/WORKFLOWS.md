# Workflows

A [definition](../../app/server/src/mp_crm/core/workflows/definition.py) describes typed nodes and edges, a trigger, and the graph entry contract. Nodes bind values from trigger data, prior steps and typed expressions. The graph validates connectivity and structural limits. Publication checks data types, resource references, permitted capabilities and metadata dependencies.

Draft authoring, publishing a version and activating it are distinct [API operations](../../app/server/src/mp_crm/api/workflow_routes.py). Authored workflow and action resources can be carried by a configuration bundle. Activation determines which version can receive new triggers. Some trigger types require an explicit execution authority because no interactive user is present.

The [publication validator](../../app/server/src/mp_crm/core/workflows/publication.py) is the authoritative check for deployable definitions. The client graph editor helps author candidate definitions. Palette items use the [shared pointer adapter](UI_COMPONENTS.md#pointer-drag) and commit insertion on release over the canvas. Vue Flow manages movement and connection gestures within the graph. See [workflow execution](WORKFLOW_EXECUTION.md) for runtime state.
