import { z } from 'zod';

const board = z.object({
  id: z.string(),
  name: z.string(),
  stages: z.array(z.object({ id: z.string(), name: z.string() })),
});
const stageRule = z.object({
  predecessorStageId: z.string(),
  successorBoardId: z.string(),
  allowedStageIds: z.array(z.string()),
});
export const dependencyRulesSchema = z.object({
  blockCompletion: z.boolean(),
  stageRules: z.array(stageRule),
  expectedVersion: z.number().int(),
  expectedPredecessorVersion: z.number().int(),
  modelRevision: z.string(),
  canEdit: z.boolean(),
  predecessorBoards: z.array(board),
  successorBoards: z.array(board),
});
export type DependencyRules = z.infer<typeof dependencyRulesSchema>;
export type DependencyRuleUpdate = Pick<
  DependencyRules,
  | 'modelRevision'
  | 'expectedVersion'
  | 'expectedPredecessorVersion'
  | 'blockCompletion'
  | 'stageRules'
>;
