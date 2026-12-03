import { z } from 'zod';
import type { InjectionKey } from 'vue';
import { segment } from '@core/http/paths';
import type { IHttpClient } from '@core/http/i-http-client';

const kind = z.enum(['place', 'person', 'equipment']);
const versions = z.record(z.string(), z.number().int());
const revisions = z.record(z.string(), z.string());
const section = z.object({ id: z.string(), name: z.string(), kind });
const target = z.object({
  id: z.string(),
  objectKey: z.enum(['PlanningResource', 'Performer']),
  sectionId: z.string(),
  name: z.string(),
  kind,
  showInCalendar: z.boolean(),
  capacity: z.number().positive(),
  version: z.number().int(),
  timeZone: z.string(),
  canReserve: z.boolean(),
  canManage: z.boolean(),
  canAssign: z.boolean().optional(),
});
const catalog = z.object({
  sections: z.array(section),
  targets: z.array(target),
  modelRevisions: revisions,
});
const allocation = z.object({
  targetId: z.string(),
  quantity: z.number().positive(),
  startAt: z.string(),
  endAt: z.string(),
});
const calendarSlot = z.discriminatedUnion('busy', [
  allocation.extend({ busy: z.literal(true) }),
  allocation.extend({
    busy: z.literal(false),
    id: z.string(),
    version: z.number().int(),
    bookingId: z.string().nullish(),
    taskId: z.string().nullish(),
    title: z.string(),
    canEdit: z.boolean(),
  }),
]);
const reservation = z.object({
  id: z.string(),
  standalone: z.boolean(),
  title: z.string(),
  startAt: z.string(),
  endAt: z.string(),
  canEdit: z.boolean(),
  taskId: z.string().nullish(),
  allocations: z.array(allocation.extend({ id: z.string().optional() })),
  expectedVersions: versions,
  modelRevisions: revisions,
});
export type ResourceCatalog = z.infer<typeof catalog>;
export type ResourceTarget = z.infer<typeof target>;
export type CalendarSlot = z.infer<typeof calendarSlot>;
export type Reservation = z.infer<typeof reservation>;
export type ReservationInput = Omit<Reservation, 'id' | 'canEdit'> & {
  responsiblePerformerId?: string;
  newTask?: {
    name: string;
    boardId?: string;
    typeId?: string;
    context?: { objectKey: string; recordId: string };
    listId?: string;
  };
};
const path = '/api/task-planning';
export class ResourcePlanningApi {
  constructor(private readonly http: IHttpClient) {}
  catalog(signal?: AbortSignal) {
    return this.http.request(path + '/resources', catalog, { signal });
  }
  calendar(startAt: string, endAt: string, targetIds: string[], signal?: AbortSignal) {
    return this.http.request(
      path + '/resource-calendar/query',
      z.object({ slots: z.array(calendarSlot) }),
      { method: 'POST', body: { startAt, endAt, targetIds }, signal },
    );
  }
  sources(signal?: AbortSignal) {
    return this.http.request(
      path + '/booking-sources',
      z.object({
        objects: z.array(z.object({ objectKey: z.string(), label: z.string() })),
        lists: z.array(z.object({ id: z.string(), name: z.string() })),
      }),
      { signal },
    );
  }
  assignments(
    id: string,
    signal?: AbortSignal,
    change?: { targetIds: string[]; expectedVersion: number; modelRevision: string },
  ) {
    return this.http.request(
      path + '/tasks/' + segment(id) + '/resources',
      z.object({
        targetIds: z.array(z.string()),
        expectedVersion: z.number(),
        modelRevision: z.string(),
        canEdit: z.boolean(),
      }),
      change ? { method: 'PUT', body: change } : { signal },
    );
  }
  backlog(targetIds: string[], offset: number, signal?: AbortSignal) {
    return this.http.request(
      path + '/resource-backlog',
      z.object({
        tasks: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            version: z.number(),
            targetIds: z.array(z.string()),
            minutes: z.number().int().positive().default(30),
            parentId: z.string().optional(),
            listId: z.string().optional(),
            listName: z.string().optional(),
            crmObject: z.string().optional(),
            color: z.string().nullish(),
          }),
        ),
        hasMore: z.boolean(),
      }),
      { method: 'POST', body: { targetIds, offset, limit: 25 }, signal },
    );
  }
  wip(
    id: string,
    body: { boardId: string; stageId: string; typeId: string; assigneeId?: string },
    signal?: AbortSignal,
  ) {
    return this.http.request(
      path + '/tasks/' + segment(id) + '/wip-preview',
      z.object({ allowed: z.boolean(), reason: z.string().nullish() }),
      { method: 'POST', body, signal },
    );
  }
  taskReservations(id: string, signal?: AbortSignal) {
    return this.http.request(
      path + '/tasks/' + segment(id) + '/reservations',
      z.object({ reservations: z.array(reservation) }),
      { signal },
    );
  }
  reservation(id: string, signal?: AbortSignal) {
    return this.http.request(path + '/reservations/' + segment(id), reservation, { signal });
  }
  save(input: ReservationInput, id?: string) {
    return this.http.request(path + '/reservations' + (id ? '/' + segment(id) : ''), reservation, {
      method: id ? 'PUT' : 'POST',
      body: input,
    });
  }
  release(
    id: string,
    expectedVersions: Record<string, number>,
    modelRevisions: Record<string, string>,
  ) {
    return this.http.request(path + '/reservations/' + segment(id), z.unknown(), {
      method: 'DELETE',
      body: { expectedVersions, modelRevisions },
    });
  }
  availability(
    startAt: string,
    endAt: string,
    durationSeconds: number,
    requirements: { targetId: string; quantity: number }[],
    signal?: AbortSignal,
    includeRescheduling = false,
  ) {
    return this.http.request(
      path + '/availability',
      z.object({
        intervals: z.array(allocation.pick({ startAt: true, endAt: true })),
        rescheduling: z
          .record(z.string(), z.array(allocation.pick({ startAt: true, endAt: true })))
          .optional(),
      }),
      {
        method: 'POST',
        body: { startAt, endAt, durationSeconds, requirements, includeRescheduling },
        signal,
      },
    );
  }
}
export const resourcePlanningPort = Symbol(
  'Resource planning',
) as InjectionKey<ResourcePlanningApi>;
