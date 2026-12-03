import { aggregateOperationSchema } from '@core/presentation/aggregate';
import { z } from 'zod';
import {
  pipelineStageSchema,
  pipelineTransitionSchema,
  wipLimits,
} from '@core/pipelines/pipelines-api';

export const maxCalendarDurationMinutes = 315_576_000 / 60;

export const taskBoardSchema = z.object({
  ...wipLimits,
  autoTypeIds: z.array(z.string()).optional(),
  defaultChildTypeId: z.string().nullish(),
  autoResourceIds: z.array(z.string().uuid()).optional(),
  id: z.string().uuid(),
  key: z.string(),
  name: z.string(),
  stages: z.array(pipelineStageSchema),
  transitions: z.array(pipelineTransitionSchema),
  calendarDurationMinutes: z.number().int().min(1).max(maxCalendarDurationMinutes).optional(),
  aggregateField: z.string().nullish(),
  aggregateOperation: aggregateOperationSchema.nullish(),
  allowedTypeIds: z.array(z.string()),
  entryStageIds: z.array(z.string()),
  defaultStageId: z.string(),
});
export const resourceModesSchema = z.object({
  person: z.enum(['none', 'wip', 'booking']),
  place: z.enum(['none', 'booking']),
  equipment: z.enum(['none', 'booking']),
});
export const taskTypesSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    isMilestone: z.boolean(),
    resourceModes: resourceModesSchema,
  }),
);
export const taskBoardCatalogSchema = z.object({
  revision: z.number().int(),
  typesRevision: z.number().int(),
  autoScheduleParents: z.boolean().optional(),
  crmOptions: z
    .object({
      subtaskDepth: z.number().int().min(1).max(32),
      manualBooking: z.boolean().nullable(),
    })
    .nullish(),
  listDefaultChildTypeId: z.string().nullish(),
  listResourceIds: z.array(z.string().uuid()).optional(),
  listAllowedTypeIds: z.array(z.string()).nullable().optional(),
  boards: z.array(taskBoardSchema),
  types: taskTypesSchema,
  canConfigure: z.boolean(),
});
export type TaskBoard = z.infer<typeof taskBoardSchema>;
export type TaskBoardCatalog = z.infer<typeof taskBoardCatalogSchema>;
export type ResourceModes = z.infer<typeof resourceModesSchema>;
export function distributionType(board: TaskBoard, current: unknown) {
  if (board.allowedTypeIds.length === 1) return board.allowedTypeIds[0];
  return typeof current === 'string' && board.allowedTypeIds.includes(current)
    ? current
    : undefined;
}
export function targetStages(board: TaskBoard, values: Record<string, unknown>) {
  const ids =
    values['boardId'] === board.id
      ? board.transitions
          .filter((edge) => edge.active && edge.fromStageId === values['stageId'])
          .map((edge) => edge.toStageId)
      : board.entryStageIds;
  return board.stages.filter((stage) => ids.includes(stage.id));
}
