import type { InjectionKey } from 'vue';
import type { HumanTasksApi } from './application/human-tasks-api';
import type { WorkflowsApi } from './application/workflows-api';
import type { RecordEnvelope } from '@core/records/contracts';
export interface WorkflowActors {
  list(offset: number, signal?: AbortSignal): Promise<RecordEnvelope[]>;
  get(id: string, signal?: AbortSignal): Promise<RecordEnvelope>;
}
export const workflowActorsPort = Symbol(
  'Workflow execution accounts',
) as InjectionKey<WorkflowActors>;
export const workflowsPort = Symbol('Workflow authoring') as InjectionKey<WorkflowsApi>;
export const humanTasksPort = Symbol('Workflow human tasks') as InjectionKey<HumanTasksApi>;
