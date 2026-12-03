import { translateUi } from '@core/i18n/ui-text';
import { computed, onScopeDispose, shallowRef } from 'vue';
import { kanbanMoveQueue, type QueuedKanbanMove } from '@core/presentation/kanban/move-queue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import { responseCommitIds } from '@core/http/commit-receipts';
import { ApiError } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { invalidateRecords } from '@core/query/invalidation';
import { useNotifications } from '@core/ui/use-notifications';
import { commitRecord } from './record-cache';
import { distributionType, type TaskBoard } from './task-boards';
import type { DraggedTask } from './task-drag';

import { recordHydrationCovered } from './use-record-queries';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from './contracts';
import type { Placement } from '@core/presentation/contracts';
import type { ReservationInput } from '@core/resources/resource-planning';

export function canAssignUnassignedTask(record: RecordEnvelope, metadata: ObjectDescriptor) {
  return (
    !!metadata.actions.update &&
    metadata.fields.some((f) => f.key === 'assignee' && f.api.write) &&
    record.relationPreviews?.assignee?.total === 0 &&
    recordHydrationCovered(record, { metadata }, { fields: ['assignee'], limit: 1 })
  );
}

export function useTaskBoards(listId: () => string | undefined) {
  const api = requireInjection(recordsPort);
  return useQuery({
    queryKey: computed(() => ['task-boards', listId()]),
    enabled: computed(() => !!listId()),
    queryFn: ({ signal }) => api.taskBoards(listId()!, signal),
  });
}

export interface TaskDistribution {
  source: DraggedTask;
  listId: string;
  board?: TaskBoard;
  stageId?: string;
  assigneeId?: string;
  placement?: Placement;
}
export function useTaskDistribution() {
  const api = requireInjection(recordsPort);
  const cache = useQueryClient();
  const labels = useLabels();
  const notices = useNotifications();
  type Prompt = { intent: TaskDistribution } & (
    | { kind: 'choice'; ids: string[] }
    | { kind: 'booking'; typeId: string }
    | { kind: 'slot'; typeId?: string; reason?: unknown }
  );
  const prompts = shallowRef<Prompt[]>([]);
  function ask(prompt: Prompt) {
    const rest = prompts.value.filter((p) => p.intent !== prompt.intent);
    prompts.value =
      prompts.value[0]?.intent === prompt.intent ? [prompt, ...rest] : [...rest, prompt];
  }
  function promptFor<K extends Prompt['kind']>(kind: K) {
    return computed({
      get: () =>
        (prompts.value[0]?.kind === kind ? prompts.value[0] : undefined) as
          Extract<Prompt, { kind: K }> | undefined,
      set: (v) => {
        if (v) ask(v);
        else if (prompts.value[0]?.kind === kind) prompts.value = prompts.value.slice(1);
      },
    });
  }
  const choice = promptFor('choice');
  const booking = promptFor('booking');
  const slotConflict = promptFor('slot');
  interface Command extends QueuedKanbanMove {
    intent: TaskDistribution;
    typeId?: string;
    reservation?: ReservationInput;
    inputs?: RecordValues;
  }
  let sequence = 0;
  const interactionRequired = Symbol('distribution requires input');
  const receipts = new Map<number, ReturnType<typeof responseCommitIds>>();
  const queue = kanbanMoveQueue<Command>({
    async save(command) {
      const { intent, typeId, reservation, inputs } = command;
      const { source, listId, board, stageId, assigneeId } = intent;
      const result = await api.distributeTask(source.record.id, {
        listId,
        boardId: board?.id ?? null,
        stageId,
        typeId,
        assigneeId,
        reservation,
        inputs,
        ...(intent.placement ? { placement: intent.placement } : {}),
        expectedVersion: command.record.version,
        modelRevision: source.modelRevision,
        timeZone: effectiveZone(labels.timeZone.value),
      });
      if (result.record) {
        prompts.value = prompts.value.filter((p) => p.intent !== intent);
        commitRecord(cache, result.record);
        receipts.set(command.sequence, responseCommitIds(result));
        return { version: result.record.version, boardRevision: 0 };
      }
      if (result.bookingRequired && typeId) ask({ kind: 'booking', intent, typeId });
      else if (result.typeChoices.length) ask({ kind: 'choice', intent, ids: result.typeChoices });
      else throw new Error(translateUi('recordsTheServerDidNotConfirmTheTask'));
      throw interactionRequired;
    },
    async refresh(command) {
      const receipt = receipts.get(command.sequence);
      receipts.delete(command.sequence);
      const affected = { Task: [command.record.id] };
      await invalidateRecords(cache, affected, affected, new Set(), receipt);
      if (command.reservation || command.intent.board?.autoResourceIds?.length)
        await cache.invalidateQueries({ queryKey: ['planning'] });
    },
    error(error, command) {
      if (error === interactionRequired) return;
      if (error instanceof ApiError && error.code === 'BOARD_BOOKING_CONFLICT') {
        ask({
          kind: 'slot',
          intent: command.intent,
          typeId: command.typeId,
          reason: error.details?.reason,
        });
        return;
      }
      notices.error(error);
      if (error instanceof ApiError && error.status === 409)
        void cache.invalidateQueries({ queryKey: ['task-boards', command.intent.listId] });
    },
  });
  onScopeDispose(queue.dispose);
  const pending = queue.moves;
  const busy = computed(
    () =>
      pending.value.length > 0 &&
      (!prompts.value[0] || pending.value.some((c) => c.intent === prompts.value[0]?.intent)),
  );
  async function move(
    intent: TaskDistribution,
    selectedType?: string,
    reservation?: ReservationInput,
    inputs?: RecordValues,
  ) {
    const { source, board } = intent;
    const typeId =
      selectedType ?? (board && distributionType(board, source.record.values['typeId']));
    if (board && !typeId) {
      ask({ kind: 'choice', intent, ids: board.allowedTypeIds });
      return false;
    }
    const sourceOption = String(source.record.values.stageId ?? 'backlog');
    const targetOption = intent.stageId ?? board?.defaultStageId ?? 'backlog';
    return queue.enqueue({
      intent,
      typeId,
      reservation,
      inputs,
      objectKey: 'Task',
      modelRevision: source.modelRevision,
      boardRevision: 0,
      sequence: ++sequence,
      record: {
        ...source.record,
        values: {
          ...source.record.values,
          boardId: board?.id ?? null,
          stageId: intent.stageId ?? board?.defaultStageId ?? null,
          typeId: typeId ?? source.record.values.typeId,
        },
      },
      placement: intent.placement ?? { kind: 'end' },
      sourceOption,
      targetOption,
    });
  }
  async function reserve(input: ReservationInput) {
    const pending = booking.value;
    return !!pending && !!(await move(pending.intent, pending.typeId, input));
  }
  async function retrySlot(inputs: RecordValues) {
    const conflict = slotConflict.value;
    if (conflict) await move(conflict.intent, conflict.typeId, undefined, inputs);
  }
  return { slotConflict, retrySlot, choice, booking, reserve, busy, move, pending };
}
