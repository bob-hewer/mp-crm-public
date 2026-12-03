import { translateUi } from '@core/i18n/ui-text';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import type { WorkflowNode } from './graph';

export const taskNodePresets = [
  {
    id: 'create-task',
    kind: 'create',
    get label() {
      return translateUi('humanTaskDelivery');
    },
    icon: 'list-check',
  },
  {
    id: 'read-task',
    kind: 'read',
    get label() {
      return translateUi('automationsGetTasks');
    },
    icon: 'list-search',
  },
  {
    id: 'update-task',
    kind: 'update',
    get label() {
      return translateUi('automationsUpdateTask');
    },
    icon: 'list-details',
  },
] as const;

export function taskPresetConfig(kind: 'create' | 'read' | 'update'): Record<string, unknown> {
  return { objectKey: 'Task', ...(kind === 'read' ? { limit: 50 } : {}) };
}

export function isTaskRecordNode(node: WorkflowNode): boolean {
  return node.config['objectKey'] === 'Task' && ['create', 'read', 'update'].includes(node.kind);
}

export function scheduleMapping(object: ObjectDescriptor): CalendarSpec | undefined {
  const mapping =
    object.ui.schedule ?? (object.key === 'Task' ? object.ui.recordViews.calendar : undefined);
  return mapping?.enabled ? mapping : undefined;
}

export function scheduleFieldKeys(object: ObjectDescriptor): string[] {
  const mapping = scheduleMapping(object);
  if (!mapping?.enabled) return [];
  const keys = [
    mapping.startField,
    mapping.endField,
    mapping.durationField,
    mapping.allDayField,
    object.key === 'Task' ? 'dueAt' : object.ui.taskDeadlineField,
  ];
  return [
    ...new Set(
      keys.filter(
        (key): key is string =>
          !!key && object.fields.some((field) => field.key === key && field.writable),
      ),
    ),
  ];
}

const taskFields = [
  'name',
  'descriptionMarkdown',
  'assignee',
  'parent',
  'predecessors',
  'successors',
  'subtasks',
  'priority',
  'completed',
];
export function taskCoreFieldKeys(object: ObjectDescriptor, kind: 'create' | 'update'): string[] {
  const keys = [
    ...taskFields,
    ...(kind === 'create' ? ['lists', 'contexts', 'boardId', 'stageId', 'typeId'] : []),
  ];
  return keys.filter((key) => object.fields.some((field) => field.key === key && field.writable));
}
