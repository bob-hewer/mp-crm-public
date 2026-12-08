import { payloadRequest, restorePayload, type PayloadSnapshot } from './payload-reuse';
import type { IHttpClient } from '@core/http/i-http-client';
import type { PipelineInputs } from '@core/pipelines/pipeline-inputs';
import { segment } from '@core/http/paths';
import { createCommandKey } from '@core/http/idempotency-key';
import type { Filter, RecordValues, RecordQuery, RelatedDraftInput } from '@core/records/contracts';
import { recordSchema } from '@core/records/contracts';
import type { CalendarSpec } from '@core/metadata/contracts';
import {
  columnsSchema,
  cardsSchema,
  boardSchema,
  movedSchema,
  calendarFeedSchema,
  type Placement,
  type CalendarRange,
} from './contracts';
export type TaskKanbanScope = Exclude<NonNullable<RecordQuery['taskWorkspace']>, { kind: 'inbox' }>;
export class PresentationsApi {
  constructor(
    private readonly http: IHttpClient,
    private readonly pipelineInputs?: PipelineInputs,
  ) {}
  board(
    key: string,
    filters: readonly Filter[],
    signal?: AbortSignal,
    search?: string,
    sort?: { field: string; direction: 'asc' | 'desc' },
    reuse?: PayloadSnapshot,
    taskWorkspace?: TaskKanbanScope,
  ) {
    return this.http.request(
      `/api/views/${segment(key)}/kanban/board`,
      { parse: (value) => boardSchema.parse(restorePayload(value, reuse)) },
      {
        method: 'POST',
        body: payloadRequest(
          {
            filters,
            ...(taskWorkspace ? { taskWorkspace } : {}),
            search,
            ...(sort ? { sortField: sort.field, sortDirection: sort.direction } : {}),
          },
          reuse,
        ),
        signal,
      },
    );
  }
  columns(key: string, filters: readonly Filter[], signal?: AbortSignal, search?: string) {
    return this.http.request(`/api/views/${segment(key)}/kanban/columns`, columnsSchema, {
      method: 'POST',
      body: { filters, search },
      signal,
    });
  }
  cards(
    key: string,
    optionKey: string | null,
    offset: number,
    filters: readonly Filter[],
    signal?: AbortSignal,
    search?: string,
    sort?: { field: string; direction: 'asc' | 'desc' },
    reuse?: PayloadSnapshot,
    taskWorkspace?: TaskKanbanScope,
  ) {
    return this.http.request(
      `/api/views/${segment(key)}/kanban/cards`,
      { parse: (value) => cardsSchema.parse(restorePayload(value, reuse)) },
      {
        method: 'POST',
        body: payloadRequest(
          {
            optionKey,
            offset,
            limit: 50,
            filters,
            ...(taskWorkspace ? { taskWorkspace } : {}),
            search,
            ...(sort ? { sortField: sort.field, sortDirection: sort.direction } : {}),
          },
          reuse,
        ),
        signal,
      },
    );
  }
  create(
    key: string,
    modelRevision: string,
    optionKey: string,
    values: RecordValues,
    idempotencyKey: string,
    timeZone?: string,
    titleLocale?: string,
    recordId?: string,
    relatedDrafts?: RelatedDraftInput[],
  ) {
    return this.http.request(`/api/views/${segment(key)}/kanban/create`, recordSchema, {
      method: 'POST',
      body: {
        modelRevision,
        optionKey,
        values,
        ...(relatedDrafts?.length && { relatedDrafts }),
        ...(recordId ? { recordId } : {}),
        ...(timeZone ? { timeZone } : {}),
        ...(titleLocale ? { titleLocale } : {}),
      },
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }
  move(
    key: string,
    recordId: string,
    expectedVersion: number,
    modelRevision: string,
    expectedBoardRevision: number,
    optionKey: string,
    placement: Placement,
  ) {
    const operation = (transitionInputs: RecordValues) =>
      this.http.request(`/api/views/${segment(key)}/kanban/move`, movedSchema, {
        method: 'POST',
        body: {
          recordId,
          expectedVersion,
          modelRevision,
          expectedBoardRevision,
          optionKey,
          placement,
          ...(Object.keys(transitionInputs).length ? { transitionInputs } : {}),
        },
        headers: { 'Idempotency-Key': createCommandKey() },
      });
    return this.pipelineInputs
      ? this.pipelineInputs.execute(key, recordId, {}, operation)
      : operation({});
  }
  calendar(
    key: string,
    range: CalendarRange,
    filters: readonly Filter[],
    signal?: AbortSignal,
    search?: string,
    reuse?: PayloadSnapshot,
    mapping?: CalendarSpec,
    fields?: readonly string[],
  ) {
    return this.http.request(
      `/api/views/${segment(key)}/calendar/query`,
      { parse: (value) => calendarFeedSchema.parse(restorePayload(value, reuse)) },
      {
        method: 'POST',
        body: payloadRequest(
          {
            ...range,
            filters,
            search,
            ...(mapping ? { mapping } : {}),
            ...(fields?.length ? { fields } : {}),
          },
          reuse,
        ),
        signal,
      },
    );
  }
  reschedule(
    key: string,
    id: string,
    expectedVersion: number,
    modelRevision: string,
    start: string,
    endExclusive: string,
    allDay?: boolean,
    timeZone?: string,
    mapping?: CalendarSpec,
  ) {
    return this.http.request(
      `/api/views/${segment(key)}/calendar/${segment(id)}/reschedule`,
      recordSchema,
      {
        method: 'POST',
        body: {
          expectedVersion,
          modelRevision,
          start,
          endExclusive,
          ...(allDay === undefined ? {} : { allDay }),
          ...(timeZone ? { timeZone } : {}),
          ...(mapping ? { mapping } : {}),
        },
      },
    );
  }
}
