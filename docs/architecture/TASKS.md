# Tasks

[Factory metadata](../../app/resources/server/metadata/system/objects) defines tasks, lists, folders, tags and their relations. Tasks use ordinary record envelopes and field capabilities. [Task workspace](../../app/server/src/mp_crm/core/access/task_workspace.py) services and the [client task module](../../app/client/src/platform/tasks) provide task-specific views, list navigation and dashboards.

A task can participate in subtask hierarchy, belong to a list and appear in a board with list or type settings. Dedicated commands move and reorder tasks, distribute them and track assignments. They enforce list visibility, allowed destinations and relation constraints. Board outcomes have a command boundary separate from board presentation.

Eligible physical CRM records can be task contexts. The [CRM task-root mapping](../../app/server/src/mp_crm/records/crm_task_root.py) and [task context rules](../../app/server/src/mp_crm/records/task_context.py) connect those records to task work without changing CRM record identity. Scheduling and resource reservations have separate contracts.

Task row transfers and sidebar list and folder reordering use one task-owned [pointer session](UI_COMPONENTS.md#pointer-drag). Task rows keep their placement rules for branches, boards and list destinations. The navigation keeps list and folder order separate from task transfer. Releasing outside a valid destination or canceling the pointer session restores the preview and leaves the stored order untouched.
