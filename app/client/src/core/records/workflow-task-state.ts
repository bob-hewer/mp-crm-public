import type { RecordEnvelope } from './contracts';

export function workflowTaskState(record: RecordEnvelope | undefined) {
  if (record?.objectKey !== 'Task') return undefined;
  const state = record.values['workflowStatus'];
  if (state === 'form' || state === 'approval' || state === 'completed' || state === 'cancelled')
    return state;
  return undefined;
}
