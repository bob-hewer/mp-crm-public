import { translateUi } from '@core/i18n/ui-text';
import type { Pipeline, PipelineStage } from './pipelines-api';

export type ColumnRuleModel = Pick<
  Pipeline,
  'id' | 'name' | 'stages' | 'transitions' | 'wipLimit' | 'wipLimitPerPerformer'
> & {
  isDefault?: boolean;
};
export interface ColumnRuleSource {
  models: ColumnRuleModel[];
  save(model: ColumnRuleModel): Promise<void>;
}

export const columnRules = {
  get transitions() {
    return translateUi('pipelinesAllowedTransitionsFromStage');
  },
  get requiredFields() {
    return translateUi('pipelinesRequiredFieldsOnEntry');
  },
  get exitRequiredFields() {
    return translateUi('pipelinesRequiredFieldsOnExit');
  },
  get workflowIds() {
    return translateUi('pipelinesAutomationsOnEntry');
  },
  get exitWorkflowIds() {
    return translateUi('settingsAutomationsOnExit');
  },
};
export type ColumnRule = keyof typeof columnRules;

export function selectedColumnRule(model: ColumnRuleModel, stage: PipelineStage, rule: ColumnRule) {
  return rule === 'transitions'
    ? model.transitions
        .filter((edge) => edge.active && edge.fromStageId === stage.id)
        .map((edge) => edge.toStageId)
    : [...(stage[rule] ?? [])];
}

export function setColumnRule(
  model: ColumnRuleModel,
  stage: PipelineStage,
  rule: ColumnRule,
  keys: string[],
) {
  if (rule !== 'transitions') {
    stage[rule] = keys;
    return;
  }
  const edges = model.transitions.filter((edge) => edge.fromStageId === stage.id);
  for (const edge of edges) edge.active = keys.includes(edge.toStageId);
  for (const target of model.stages) {
    if (!keys.includes(target.id) || edges.some((edge) => edge.toStageId === target.id)) continue;
    model.transitions.push({
      id: crypto.randomUUID(),
      name: stage.label + ' → ' + target.label,
      fromStageId: stage.id,
      toStageId: target.id,
      active: true,
      requiredFields: [],
      conditions: null,
      workflowIds: [],
    });
  }
}
