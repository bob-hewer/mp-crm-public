import type { RelatedDraftInput, RelatedDraftPreview } from './contracts';
import { recordExchangeLimits, type ImportIntent } from './record-exchange-contracts';
import { LocalizedError, validationMessageSchema } from '@core/i18n/localized-error';
import type { Placement } from '@core/presentation/contracts';
import { planningMetricResult, type PlanningMetricRequest } from '@core/analytics/planning-metric';
import type { ReservationRelease } from '@core/resources/release-future-reservations';
import type { ReservationInput } from '@core/resources/resource-planning';
import { dependencyRulesSchema, type DependencyRuleUpdate } from './task-dependency-rules';
import type { IHttpClient } from '@core/http/i-http-client';
import { isTaskScheduleEdit, type TaskSchedules } from './task-schedules';
import type { PipelineInputs } from '@core/pipelines/pipeline-inputs';
import {
  fieldValueSnapshotSchema,
  type FieldValueRequest,
} from '@core/fields/field-value-snapshot';
import {
  pipelineMetricResponseSchema,
  type PipelineMetricRequest,
} from '@core/analytics/pipeline-metric-contracts';
import { segment } from '@core/http/paths';
import { CommandCancelledError } from '@core/http/errors';
import {
  payloadRequest,
  restorePayload,
  type PayloadSnapshot,
} from '@core/presentation/payload-reuse';
import {
  recordSchema,
  recordChangesSchema,
  pageSchema,
  trashPageSchema,
  trashRecordSchema,
  hydratedPageSchema,
  explicitRelationHydrationSchema,
  type RelationHydration,
  type Filter,
  type TableRecordQuery,
  type RecordQuery,
  type RecordEnvelope,
  type RecordValues,
} from './contracts';
import { layoutSchema } from '@core/layouts/contracts';
import { taskRepeatStateSchema, type TaskRepeatRule } from './task-repeat';
import { taskRemindersSchema, type ReminderRule } from './task-reminders';
import { z } from 'zod';

import {
  taskBoardCatalogSchema,
  taskTypesSchema,
  type TaskBoard,
  type ResourceModes,
} from './task-boards';

const trashPurgeSchema = z.object({ purged: z.number().int().nonnegative() });
const tablePageSchema = hydratedPageSchema.safeExtend({ layout: layoutSchema });
const enumOptionSchema = z.object({ key: z.string(), label: z.string(), color: z.string() });
const taskListLocationSchema = z.object({
  kind: z.enum(['inbox', 'list', 'crm']),
  ambiguous: z.boolean(),
  templateKey: z.string().optional(),
  layout: layoutSchema.optional(),
  listId: z.string().optional(),
  crmObject: z.string().optional(),
});

function automationHeaders(skip = false): Record<string, string> {
  return skip ? { 'X-MP-Ignore-Workflows': 'true' } : {};
}

function boundedExchangeBody(body: object) {
  const rawBody = JSON.stringify(body);
  if (new TextEncoder().encode(rawBody).byteLength > recordExchangeLimits.bodyMiB * 1024 ** 2)
    throw new LocalizedError('recordsExchangeRequestLimit', {
      value1: String(recordExchangeLimits.bodyMiB),
    });
  return body;
}

const generatedDraftSchema = z.object({
  values: z.record(z.string(), z.string()),
  expressionNumbers: z.record(z.string(), z.string()),
});
export type GeneratedDraft = z.infer<typeof generatedDraftSchema>;

export class RecordsApi {
  constructor(
    private readonly http: IHttpClient,
    private readonly pipelineInputs?: PipelineInputs,
    private readonly schedules?: TaskSchedules,
    private readonly release?: ReservationRelease,
  ) {}
  fieldValue(input: FieldValueRequest, signal?: AbortSignal) {
    return this.http.request(
      '/api/field-values/snapshot',
      fieldValueSnapshotSchema.refine(
        (value) =>
          value.objectKey === input.objectKey &&
          value.recordId === input.recordId &&
          value.fieldKey === input.fieldKey &&
          value.atVersion === input.expectedVersion &&
          value.modelRevision === input.modelRevision &&
          value.policyRevision === input.policyRevision,
      ),
      { method: 'POST', body: input, signal },
    );
  }
  trash(key: string, query: RecordQuery, signal?: AbortSignal) {
    return this.http.request(`/api/records/${segment(key)}/trash/query`, trashPageSchema, {
      method: 'POST',
      body: query,
      signal,
    });
  }
  emptyTrash(key: string, modelRevision: string) {
    return this.http.request(`/api/records/${segment(key)}/trash/empty`, trashPurgeSchema, {
      method: 'POST',
      body: { modelRevision },
    });
  }
  purgeTrashedRecord(key: string, id: string, expectedVersion: number, modelRevision: string) {
    return this.http.request(
      `/api/records/${segment(key)}/trash/${segment(id)}/purge`,
      trashPurgeSchema,
      { method: 'POST', body: { expectedVersion, modelRevision } },
    );
  }
  trashedRecord(key: string, id: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/records/${segment(key)}/trash/${segment(id)}`,
      trashRecordSchema,
      { signal },
    );
  }
  planningMetric(body: PlanningMetricRequest, signal?: AbortSignal) {
    return this.http.request('/api/analytics/Task/planning-metric', planningMetricResult, {
      method: 'POST',
      body,
      signal,
    });
  }
  pipelineMetric(key: string, body: PipelineMetricRequest, signal?: AbortSignal) {
    return this.http.request(
      `/api/analytics/${segment(key)}/pipeline`,
      pipelineMetricResponseSchema,
      { method: 'POST', body, signal },
    );
  }

  aggregate(
    key: string,
    body: {
      aggregate: 'count' | 'sum' | 'avg' | 'min' | 'max';
      field?: string;
      groupBy?: string;
      filters: Filter[];
      scope?: { objectKey: string; recordId: string; relationField?: string };
    },
    signal?: AbortSignal,
  ) {
    return this.http.request(
      `/api/analytics/${segment(key)}/aggregate`,
      z.object({
        items: z.array(
          z.object({
            group: z.string().nullable(),
            value: z.string().nullable(),
            rows: z.number().int(),
            nonNull: z.number().int(),
          }),
        ),
        truncated: z.boolean(),
        dependencies: z.array(z.string()).optional(),
      }),
      { method: 'POST', body, signal },
    );
  }

  activity(key: string, filters: Filter[], signal?: AbortSignal) {
    return this.http.request(
      `/api/analytics/${segment(key)}/activity`,
      z.object({
        dependencies: z.array(z.string()).optional(),
        items: z.array(
          z.object({
            id: z.string(),
            recordId: z.string(),
            createdAt: z.string(),
            eventType: z.string(),
            fields: z.array(z.string()),
          }),
        ),
      }),
      { method: 'POST', body: { filters }, signal },
    );
  }

  creationTitleNumber(key: string, signal?: AbortSignal, recordId?: string) {
    return this.http.request(
      `/api/records/${segment(key)}/creation-title-number${recordId ? `?recordId=${segment(recordId)}` : ''}`,
      z.object({ number: z.number().int().positive() }),
      { signal },
    );
  }

  changes(key: string, id: string, since: number, signal?: AbortSignal) {
    return this.http.request(
      `/api/records/${segment(key)}/${segment(id)}/changes?since_version=${since}`,
      recordChangesSchema,
      { signal },
    );
  }

  reserveGeneratedDraft(key: string, modelRevision: string, recordId: string) {
    return this.http.request(`/api/records/${segment(key)}/generated-draft`, generatedDraftSchema, {
      method: 'POST',
      body: { modelRevision, recordId },
    });
  }

  discardGeneratedDraft(key: string, recordId: string) {
    return this.http.request(
      `/api/records/${segment(key)}/generated-draft/${segment(recordId)}`,
      z.void(),
      { method: 'DELETE' },
    );
  }

  preview(
    key: string,
    body: RelatedDraftPreview & {
      modelRevision: string;
      values: RecordValues;
      recordId?: string;
      draftRecordId?: string;
      expectedVersion?: number;
      timeZone?: string;
    },
    signal: AbortSignal,
  ) {
    return this.http.request(
      `/api/records/${segment(key)}/preview`,
      z.object({ values: z.record(z.string(), z.unknown()) }),
      {
        method: 'POST',
        body,
        signal,
      },
    );
  }

  labels(key: string, ids: string[], signal?: AbortSignal) {
    return this.http.request(
      `/api/records/${segment(key)}/labels`,
      z.object({ items: z.array(z.object({ id: z.string(), label: z.string() })) }),
      {
        method: 'POST',
        body: { ids, limit: 50, offset: 0 },
        signal,
      },
    );
  }

  authors(key: string, id: string, signal?: AbortSignal) {
    const author = z.object({
      id: z.string(),
      label: z.string(),
      readable: z.boolean(),
      image: z.unknown().optional(),
      virtual: z.boolean().optional(),
      avatar: z.string().nullable().optional(),
    });
    return this.http.request(
      `/api/records/${segment(key)}/${segment(id)}/authors`,
      z.object({
        createdBy: author.nullable().optional(),
        updatedBy: author.nullable().optional(),
      }),
      { signal },
    );
  }

  searchLabels(key: string, search: string, offset: number, signal?: AbortSignal) {
    return this.http.request(
      `/api/records/${segment(key)}/labels`,
      z.object({
        items: z.array(z.object({ id: z.string(), label: z.string() })),
        total: z.number(),
      }),
      { method: 'POST', body: { search, offset, limit: 20 }, signal },
    );
  }

  query(key: string, query: RecordQuery, signal?: AbortSignal) {
    return this.http.request(`/api/records/${segment(key)}/query`, pageSchema, {
      method: 'POST',
      body: query,
      signal,
    });
  }

  exportRows(key: string, fields: string[], query?: TableRecordQuery, recordIds?: string[]) {
    return this.http.request(
      `/api/records/${segment(key)}/export`,
      z.object({
        rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
      }),
      { method: 'POST', body: { fields, query, recordIds } },
    );
  }

  importRows(
    key: string,
    payload: ImportIntent,
    modelRevision: string,
    idempotencyKey: string,
    titleLocale: string,
  ) {
    const { skipAutomations, ...table } = payload;
    return this.http.request(
      `/api/records/${segment(key)}/import`,
      z.object({ created: z.number().int().nonnegative() }),
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey, ...automationHeaders(skipAutomations) },
        body: boundedExchangeBody({ ...table, modelRevision, titleLocale }),
      },
    );
  }

  previewImport(key: string, payload: ImportIntent, modelRevision: string, titleLocale: string) {
    const { skipAutomations, ...table } = payload;
    return this.http.request(
      `/api/records/${segment(key)}/import/preview`,
      z.object({
        rows: z.number().int().nonnegative(),
        invalidRows: z.number().int().nonnegative(),
        matches: z.object({
          matched: z.number().int().nonnegative(),
          missing: z.number().int().nonnegative(),
          ambiguous: z.number().int().nonnegative(),
        }),
        errors: z.array(validationMessageSchema),
        newFields: z.array(z.string()),
      }),
      {
        method: 'POST',
        headers: automationHeaders(skipAutomations),
        body: boundedExchangeBody({ ...table, modelRevision, titleLocale }),
      },
    );
  }

  selectionSnapshot(key: string, query: TableRecordQuery, signal?: AbortSignal) {
    return this.http.request(
      `/api/records/${segment(key)}/selection`,
      z.array(z.tuple([z.string().uuid(), z.number().int().positive()])),
      { method: 'POST', body: query, signal },
    );
  }

  page(key: string, query: TableRecordQuery, signal?: AbortSignal, reuse?: PayloadSnapshot) {
    return this.http.request(
      `/api/views/${segment(key)}/table/query`,
      { parse: (value) => tablePageSchema.parse(restorePayload(value, reuse)) },
      {
        method: 'POST',
        body: payloadRequest({ ...query }, reuse),
        signal,
      },
    );
  }

  get(
    key: string,
    id: string,
    signal?: AbortSignal,
    hydration?: RelationHydration,
    observe = false,
  ) {
    const query = new URLSearchParams({ observe: String(observe) });
    if (hydration)
      query.set(
        'hydrateRelations',
        JSON.stringify(explicitRelationHydrationSchema.parse(hydration)),
      );
    return this.http.request(`/api/records/${segment(key)}/${segment(id)}?${query}`, recordSchema, {
      signal,
    });
  }

  create(
    key: string,
    modelRevision: string,
    values: RecordValues,
    idempotencyKey: string,
    timeZone?: string,
    titleLocale?: string,
    crmObject?: string,
    taskReminders?: ReminderRule[],
    recordId?: string,
    relatedDrafts?: RelatedDraftInput[],
  ) {
    return this.http.request(`/api/records/${segment(key)}`, recordSchema, {
      method: 'POST',
      body: {
        modelRevision,
        values,
        ...(relatedDrafts?.length && { relatedDrafts }),
        ...(recordId ? { recordId } : {}),
        ...(crmObject ? { crmObject } : {}),
        ...(taskReminders?.length ? { taskReminders } : {}),
        ...(timeZone ? { timeZone } : {}),
        ...(titleLocale ? { titleLocale } : {}),
      },
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }

  update(
    key: string,
    id: string,
    expectedVersion: number,
    modelRevision: string,
    values: RecordValues,
    timeZone?: string,
    titleLocale?: string,
    canDispatch?: () => boolean,
  ) {
    if (this.schedules && isTaskScheduleEdit(key, values)) {
      return this.schedules.update(
        id,
        {
          expectedVersion,
          modelRevision,
          values,
          ...(timeZone ? { timeZone } : {}),
        },
        canDispatch,
      );
    }
    const write = (inputs: RecordValues, release: boolean) => {
      if (canDispatch?.() === false) throw new CommandCancelledError();
      return this.http.request(`/api/records/${segment(key)}/${segment(id)}`, recordSchema, {
        method: 'PATCH',
        body: {
          ...(release ? { releaseFutureReservations: true } : {}),
          expectedVersion,
          modelRevision,
          values: inputs,
          ...(timeZone ? { timeZone } : {}),
          ...(titleLocale ? { titleLocale } : {}),
        },
      });
    };
    const operation = (inputs: RecordValues) =>
      key === 'Task' && this.release
        ? this.release.execute((release) => write(inputs, release))
        : write(inputs, false);
    return this.pipelineInputs
      ? this.pipelineInputs.execute(key, id, values, operation)
      : operation(values);
  }

  crmTaskOutcome(
    id: string,
    outcome: 'open' | 'success' | 'failure',
    expectedVersion: number,
    modelRevision: string,
    timeZone: string,
  ) {
    const write = (inputs: RecordValues, release: boolean) =>
      this.http.request(
        '/api/task-planning/tasks/' + segment(id) + '/outcome',
        z.object({ taskVersion: z.number().int(), recordVersion: z.number().int() }),
        {
          method: 'POST',
          body: {
            ...(release ? { releaseFutureReservations: true } : {}),
            outcome,
            expectedVersion,
            modelRevision,
            timeZone,
            inputs,
          },
        },
      );
    const operation = (inputs: RecordValues) =>
      this.release
        ? this.release.execute((release) => write(inputs, release))
        : write(inputs, false);
    return this.pipelineInputs
      ? this.pipelineInputs.execute('Task', id, {}, operation)
      : operation({});
  }

  crmTaskImpact(objectKey: string, signal?: AbortSignal) {
    return this.http.request(
      '/api/task-planning/contexts/' + segment(objectKey) + '/impact',
      z.object({ count: z.number().int().nonnegative() }),
      { signal },
    );
  }

  crmRootTask(objectKey: string, recordId: string, signal?: AbortSignal) {
    return this.http.request(
      '/api/task-planning/contexts/' + segment(objectKey) + '/' + segment(recordId) + '/root',
      z.object({
        active: z.boolean(),
        taskId: z.string().uuid().nullable(),
        outcome: z.enum(['open', 'success', 'failure']).nullable(),
        taskVersion: z.number().nullable(),
        recordVersion: z.number(),
      }),
      { signal },
    );
  }

  dependencyRules(
    successor: string,
    predecessor: string,
    update?: DependencyRuleUpdate,
    signal?: AbortSignal,
  ) {
    const path =
      '/api/records/Task/' +
      segment(successor) +
      '/predecessors/' +
      segment(predecessor) +
      '/rules';
    return this.http.request(
      path,
      dependencyRulesSchema,
      update ? { method: 'PUT', body: update, signal } : { signal },
    );
  }

  taskRepeat(id: string, signal?: AbortSignal) {
    return this.http.request(`/api/records/Task/${segment(id)}/repeat`, taskRepeatStateSchema, {
      signal,
    });
  }

  taskReminders(id: string, signal?: AbortSignal) {
    return this.http.request(`/api/records/Task/${segment(id)}/reminders`, taskRemindersSchema, {
      signal,
    });
  }

  saveTaskReminders(id: string, revision: string | null, rules: ReminderRule[]) {
    return this.http.request(`/api/records/Task/${segment(id)}/reminders`, taskRemindersSchema, {
      method: 'PUT',
      body: { revision, rules },
    });
  }

  configureTaskRepeat(
    id: string,
    input: {
      expectedVersion: number;
      modelRevision: string;
      token: string | null;
      rule: TaskRepeatRule | null;
    },
  ) {
    return this.http.request(`/api/records/Task/${segment(id)}/repeat`, taskRepeatStateSchema, {
      method: 'PUT',
      body: input,
    });
  }

  moveTaskToList(
    id: string,
    input: {
      expectedVersion: number;
      modelRevision: string;
      sourceListId?: string;
      targetListId?: string;
      crmObject?: string;
      crmRecordId?: string;
      parentId?: string;
      detachRecord?: boolean;
      linkOnly?: boolean;
      confirmed: boolean;
      timeZone: string;
    },
  ) {
    return this.http.request(
      `/api/records/Task/${segment(id)}/move-list`,
      z.object({
        confirmationRequired: z.boolean(),
        record: recordSchema.nullable(),
        contextRequired: z.boolean(),
      }),
      { method: 'POST', body: input },
    );
  }

  taskBoards(listId: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/task-planning/lists/${segment(listId)}/boards`,
      taskBoardCatalogSchema,
      { signal },
    );
  }

  saveTaskBoards(
    listId: string,
    expectedRevision: number,
    boards: (TaskBoard | Pick<TaskBoard, 'id' | 'name' | 'key' | 'allowedTypeIds'>)[],
    listAllowedTypeIds?: string[] | null,
    listResourceIds?: string[],
    listDefaultChildTypeId?: string | null,
    crmOptions?: { subtaskDepth: number; manualBooking: boolean | null },
    autoScheduleParents?: boolean,
  ) {
    return this.http.request(
      `/api/task-planning/lists/${segment(listId)}/boards`,
      taskBoardCatalogSchema,
      {
        method: 'PUT',
        body: {
          expectedRevision,
          boards,
          listAllowedTypeIds,
          listResourceIds,
          listDefaultChildTypeId,
          crmOptions,
          autoScheduleParents,
        },
      },
    );
  }

  saveTaskType(
    id: string,
    expectedRevision: number,
    name: string,
    settings: { resourceModes: ResourceModes; isMilestone: boolean } | { copyFrom: string },
  ) {
    return this.http.request(
      `/api/task-planning/types/${segment(id)}`,
      z.object({ revision: z.number().int(), types: taskTypesSchema }),
      { method: 'PUT', body: { expectedRevision, name, ...settings } },
    );
  }

  distributeTask(
    id: string,
    input: {
      listId: string;
      boardId: string | null;
      stageId?: string;
      typeId?: string;
      assigneeId?: string;
      placement?: Placement;
      reservation?: ReservationInput;
      inputs?: RecordValues;
      expectedVersion: number;
      modelRevision: string;
      timeZone: string;
    },
  ) {
    const write = (inputs: RecordValues, release: boolean) =>
      this.http.request(
        `/api/records/Task/${segment(id)}/distribute`,
        z.object({
          record: recordSchema.nullable(),
          typeChoices: z.array(z.string()),
          bookingRequired: z.boolean().optional(),
        }),
        {
          method: 'POST',
          body: { ...input, inputs, ...(release ? { releaseFutureReservations: true } : {}) },
        },
      );
    const operation = (inputs: RecordValues) =>
      this.release
        ? this.release.execute((release) => write(inputs, release))
        : write(inputs, false);
    return this.pipelineInputs
      ? this.pipelineInputs.execute('Task', id, input.inputs ?? {}, operation)
      : operation(input.inputs ?? {});
  }

  taskListLocation(id: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/records/Task/${segment(id)}/list-template`,
      taskListLocationSchema,
      { signal },
    );
  }

  taskListLocations(ids: string[], signal?: AbortSignal) {
    return this.http.request(
      '/api/records/Task/list-locations',
      z.record(z.string(), taskListLocationSchema),
      { method: 'POST', body: { ids }, signal },
    );
  }

  markTaskAssignmentSeen(
    record: Pick<RecordEnvelope, 'id' | 'version' | 'modelRevision'>,
    signal?: AbortSignal,
  ) {
    return this.http.request(
      `/api/records/Task/${segment(record.id)}/assignment-seen`,
      z.object({ changed: z.boolean() }),
      {
        method: 'POST',
        signal,
        body: { expectedVersion: record.version, modelRevision: record.modelRevision },
      },
    );
  }

  reorderTaskInList(
    id: string,
    input: {
      expectedVersion: number;
      modelRevision: string;
      listId?: string;
      anchor: string;
      asSibling?: boolean;
      placement: 'before' | 'after';
    },
  ) {
    return this.http.request(
      `/api/records/Task/${segment(id)}/reorder-list`,
      z.object({ reordered: z.literal(true) }),
      {
        method: 'POST',
        body: input,
      },
    );
  }

  updateMany(
    key: string,
    records: { id: string; expectedVersion: number }[],
    modelRevision: string,
    values: RecordValues,
    timeZone: string,
    titleLocale: string,
    skipAutomations = false,
  ) {
    return this.http.request(
      `/api/records/${segment(key)}/update-many`,
      z.object({ updated: z.number().int().nonnegative() }),
      {
        method: 'POST',
        headers: automationHeaders(skipAutomations),
        body: boundedExchangeBody({ records, modelRevision, values, timeZone, titleLocale }),
      },
    );
  }

  deleteMany(
    key: string,
    records: { id: string; expectedVersion: number }[],
    modelRevision: string,
    skipAutomations = false,
  ) {
    return this.http.request(
      `/api/records/${segment(key)}/delete-many`,
      z.object({ deleted: z.literal(true) }),
      {
        method: 'POST',
        headers: automationHeaders(skipAutomations),
        body: boundedExchangeBody({ records, modelRevision }),
      },
    );
  }

  delete(key: string, id: string, expectedVersion: number, modelRevision: string) {
    return this.http.request(
      `/api/records/${segment(key)}/${segment(id)}/delete`,
      z.object({ deleted: z.literal(true) }),
      {
        method: 'POST',
        body: { expectedVersion, modelRevision },
      },
    );
  }

  restore(key: string, id: string, expectedVersion: number, modelRevision: string) {
    return this.http.request(`/api/records/${segment(key)}/${segment(id)}/restore`, recordSchema, {
      method: 'POST',
      body: { expectedVersion, modelRevision },
    });
  }

  addCustomOption(key: string, fieldKey: string, modelRevision: string, label: string) {
    return this.http.request(
      `/api/records/${segment(key)}/fields/${segment(fieldKey)}/options`,
      enumOptionSchema,
      { method: 'POST', body: { modelRevision, label } },
    );
  }
}
