import { factoryLabels } from './factory-labels';
import { translateUi } from './ui-text';

const systemOptionLabels: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'Task.priority': {
    low: 'taskPriorityLow',
    normal: 'taskPriorityNormal',
    high: 'taskPriorityHigh',
    urgent: 'taskPriorityUrgent',
  },
  'Task.taskOutcome': {
    open: 'tasksOutcomeOpen',
    success: 'completed',
    failure: 'automationsCancelled',
  },
  'Task.workflowStatus': {
    form: 'tasksWorkflowForm',
    approval: 'approvalTask',
    completed: 'completed',
    cancelled: 'automationsCancelled',
  },
  'ResourceSection.kind': {
    place: 'resourcesKindPlace',
    person: 'resourcesKindPerson',
    equipment: 'tasksEquipment',
  },
};

export function systemOptionLabel(
  objectKey: string | undefined,
  fieldKey: string,
  optionKey: string,
  authored: string,
  translate: (key: string) => string = translateUi,
): string {
  const labels = systemOptionLabels[`${objectKey}.${fieldKey}`];
  const key = labels?.[optionKey];
  return typeof key === 'string' && factoryLabels.en.common[key] === authored
    ? translate(key)
    : authored;
}
