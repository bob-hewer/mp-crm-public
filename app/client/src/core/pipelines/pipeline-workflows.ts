import type { InjectionKey } from 'vue';
export interface PipelineWorkflows {
  list(
    objectKey: string,
    signal?: AbortSignal,
    linkedIds?: readonly string[],
  ): Promise<{ items: { id: string; name: string; published: boolean }[] }>;
  create(objectKey: string, name: string): Promise<{ id: string; name: string }>;
}
export const pipelineWorkflowsPort = Symbol(
  'Published pipeline workflows',
) as InjectionKey<PipelineWorkflows>;
