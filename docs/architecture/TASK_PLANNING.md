# Task Planning

Tasks have scheduled windows and a deadline model that can account for a parent's schedule. [Schedule planning](../../app/server/src/mp_crm/records/task_deadline.py) uses typed windows and proposed edits to validate updates. [Task schedule services](../../app/server/src/mp_crm/core/access/task_schedules.py) expose command and preview behavior for relevant record surfaces.

[Dependency settings](../../app/server/src/mp_crm/records/task_dependencies.py) associate predecessor stage conditions with task behavior. Rules are checked through the task dependency graph. [Recurrence](../../app/server/src/mp_crm/records/task_recurrence.py) supports planned calendar advancement or after-completion rules with an explicit time zone. Reminder and repeat services enqueue durable jobs for due work.

The client projects schedules into [Gantt](../../app/client/src/platform/tasks/TaskGantt.vue) and task calendar views. Edit requests go through schedule commands so desktop and calendar surfaces use the same domain constraints.

The task workspace keeps a split pane beside desktop lists. In mobile mode, the list occupies the content area and the selected task opens in the existing mobile card. [Task workspace](../../app/client/src/platform/tasks/TasksWorkspace.vue)
