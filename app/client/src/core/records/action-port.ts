import type { InjectionKey } from 'vue';
import type { ActionScope } from './action-scope';

export interface RecordAction {
  workflowId: string;
  versionId: string;
  key: string;
  label: string;
  icon: string;
  color: string;
  target: 'entity' | 'record' | 'selection';
  scope?: ActionScope;
  iconOnly?: boolean;
  position: number;
  variant?: 'solid' | 'outline' | 'soft' | 'ghost' | 'link';
}
export interface RecordActionsPort {
  list(
    objectKey: string,
    surface: string,
    signal?: AbortSignal,
  ): Promise<{ items: RecordAction[] }>;
  invoke(
    workflowId: string,
    objectKey: string,
    recordIds: string[],
    surface: string,
    idempotencyKey: string,
  ): Promise<{ runId: string; status: string }>;
}
export const recordActionsPort = Symbol(
  'Record action extensions',
) as InjectionKey<RecordActionsPort>;
