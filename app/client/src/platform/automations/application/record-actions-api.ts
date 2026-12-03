import { z } from 'zod';
import type { QueryClient } from '@tanstack/vue-query';
import { sessionKey, type Session } from '@core/auth/contracts';
import { humanTaskSchema, type HumanTask } from './human-tasks-api';

export type ConfirmedForm = HumanTask & { openingId?: string };

export interface OpeningForm {
  id: string;
  versionId: string;
  kind: 'form';
  spec: HumanTask['spec'];
  runRevision?: undefined;
}

import type { IHttpClient } from '@core/http/i-http-client';
import type { RecordActionsPort } from '@core/records/action-port';
import { segment, queryString } from '@core/http/paths';
const actions = z.object({
  items: z.array(
    z.object({
      inlineForm: humanTaskSchema.shape.spec.optional(),
      workflowId: z.string().uuid(),
      versionId: z.string().uuid(),
      key: z.string(),
      label: z.string(),
      icon: z.string(),
      color: z.string(),
      target: z.enum(['entity', 'record', 'selection']),
      scope: z.enum(['object', 'record', 'selection']).optional(),
      iconOnly: z.boolean().optional(),
      position: z.number().int().min(-100).max(100),
      variant: z.enum(['solid', 'outline', 'soft', 'ghost', 'link']).optional(),
    }),
  ),
});
export class RecordActionsApi implements RecordActionsPort {
  constructor(
    private readonly http: IHttpClient,
    private readonly cache?: QueryClient,
  ) {}
  list(objectKey: string, surface: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/workflow-actions${queryString({ object_key: objectKey, surface })}`,
      actions,
      { signal },
    );
  }
  async invoke(
    workflowId: string,
    objectKey: string,
    recordIds: string[],
    surface: string,
    idempotencyKey: string,
  ) {
    const cache = this.cache;
    const session = cache?.getQueryData<Session>(sessionKey);
    const actor = session?.authenticated ? session.user.id : undefined;
    const sessionQuery = cache?.getQueryCache().find({ queryKey: sessionKey, exact: true });
    const action = cache
      ?.getQueryData<z.infer<typeof actions>>(['record-actions', objectKey, surface])
      ?.items.find((item) => item.workflowId === workflowId);
    const openingKey = ['workflow-tasks', 'opening', actor];
    if (actor && action?.inlineForm) {
      cache?.setQueryData<OpeningForm>(openingKey, {
        id: idempotencyKey,
        versionId: action.versionId,
        kind: 'form',
        spec: action.inlineForm,
      });
    }
    try {
      const result = await this.http.request(
        `/api/workflow-actions/${segment(workflowId)}/invoke`,
        z.object({
          runId: z.string().uuid(),
          status: z.string(),
          versionId: z.string().uuid().optional(),
          inlineForm: humanTaskSchema.optional(),
        }),
        { method: 'POST', body: { objectKey, recordIds, surface, idempotencyKey } },
      );
      const current = cache?.getQueryData<Session>(sessionKey);
      const task = result.inlineForm;
      if (
        task &&
        actor &&
        task.assigneeId === actor &&
        task.runId === result.runId &&
        current?.authenticated &&
        current.user.id === actor &&
        cache?.getQueryCache().find({ queryKey: sessionKey, exact: true }) === sessionQuery
      ) {
        const key = ['workflow-tasks', 'inline', actor];
        await cache?.cancelQueries({ queryKey: key, exact: true });
        const latest = cache?.getQueryData<Session>(sessionKey);
        if (
          latest?.authenticated &&
          latest.user.id === actor &&
          cache?.getQueryCache().find({ queryKey: sessionKey, exact: true }) === sessionQuery
        ) {
          const confirmed: ConfirmedForm =
            result.versionId === action?.versionId ? { ...task, openingId: idempotencyKey } : task;
          cache?.setQueryData<{ items: ConfirmedForm[] }>(key, (previous) => ({
            items: [confirmed, ...(previous?.items ?? []).filter((item) => item.id !== task.id)],
          }));
        }
      }
      return result;
    } finally {
      if (cache?.getQueryData<OpeningForm>(openingKey)?.id === idempotencyKey) {
        cache.setQueryData(openingKey, null);
      }
    }
  }
}
