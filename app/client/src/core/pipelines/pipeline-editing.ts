import { translateUi } from '@core/i18n/ui-text';
import { validWipLimits } from './pipelines-api';
import type { Pipeline, PipelineStage, PipelineTransition } from './pipelines-api';

export const stageRoles = {
  get start() {
    return translateUi('pipelinesInitial');
  },
  get normal() {
    return translateUi('comfortable');
  },
  get success() {
    return translateUi('fieldsSuccess');
  },
  get failure() {
    return translateUi('cancel');
  },
};
export function newStage(model: Pick<Pipeline, 'stages'>, label: string): PipelineStage {
  return {
    id: crypto.randomUUID(),
    key: `stage_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
    label,
    color: '#8794db',
    order: model.stages.length,
    role: 'normal',
    requiredFields: [],
    conditions: null,
    workflowIds: [],
    position: { x: model.stages.length * 160, y: 200 },
  };
}

export function newPipeline(index: number): Pipeline {
  const pipelineKey = `pipeline_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const specs = [
    ['new', 'pipelinesStageNew', '#6495ed', 'start'],
    ['in_progress', 'pipelinesStageInProgress', '#a78bfa', 'normal'],
    ['completed', 'pipelinesStageCompleted', '#34b899', 'success'],
    ['cancelled', 'pipelinesStageCancelled', '#e76d7b', 'failure'],
  ] as const;
  const stages: PipelineStage[] = specs.map(([key, labelKey, color, role], order) => ({
    id: crypto.randomUUID(),
    key: `${pipelineKey}_${key}`,
    label: translateUi(labelKey),
    color,
    role,
    order,
    requiredFields: [],
    conditions: null,
    workflowIds: [],
    position: { x: order * 240, y: role === 'failure' ? 220 : 80 },
  }));
  const transitions: PipelineTransition[] = [
    [0, 1],
    [1, 2],
    [0, 3],
    [1, 3],
  ].map(([from, to]) => ({
    id: crypto.randomUUID(),
    name: `${stages[from!]!.label} → ${stages[to!]!.label}`,
    fromStageId: stages[from!]!.id,
    toStageId: stages[to!]!.id,
    active: true,
    requiredFields: [],
    conditions: null,
    workflowIds: [],
  }));
  return {
    id: crypto.randomUUID(),
    key: pipelineKey,
    name: translateUi('pipelinesDefaultName', index),
    active: true,
    isDefault: false,
    successLabel: translateUi('pipelinesCompleteAction'),
    failureLabel: translateUi('pipelinesCancelAction'),
    reopenLabel: translateUi('pipelinesReopenAction'),
    stages,
    transitions,
    protectedStageIds: stages.filter((stage) => stage.role !== 'normal').map((stage) => stage.id),
  };
}
/** Mirrors structural constraints for immediate editor feedback; server is authoritative. */
export function pipelineIssues(models: Pipeline[]): string[] {
  const issues: string[] = [];
  const active = models.filter((model) => model.active);
  if (active.length && active.filter((model) => model.isDefault).length !== 1)
    issues.push(translateUi('pipelinesSelectOneActiveDefaultPipeline'));
  for (const model of models) {
    if (!validWipLimits(model) || model.stages.some((stage) => !validWipLimits(stage)))
      issues.push(translateUi('pipelinesTheWIPLimitMustBeAPositive'));
    if (!model.name.trim()) issues.push(translateUi('pipelinesEnterAPipelineName'));
    for (const role of ['start', 'success', 'failure'] as const) {
      if (model.stages.filter((stage) => stage.role === role).length !== 1)
        issues.push(
          translateUi(
            'pipelinesValue1ExactlyOneValue2StageIsRequired',
            model.name,
            stageRoles[role],
          ),
        );
    }
    for (const stage of model.stages.filter((stage) => ['success', 'failure'].includes(stage.role)))
      if (
        !model.transitions.some(
          (transition) => transition.active && transition.toStageId === stage.id,
        )
      )
        issues.push(
          translateUi('pipelinesValue1AddAnActiveTransitionToStage', model.name, stage.label),
        );
    if (new Set(model.stages.map((stage) => stage.key)).size !== model.stages.length)
      issues.push(translateUi('pipelinesValue1StageValuesMustBeUnique', model.name));
    for (const edge of model.transitions)
      if (
        model.stages.some(
          (stage) => stage.id === edge.fromStageId && ['success', 'failure'].includes(stage.role),
        )
      )
        issues.push(translateUi('pipelinesValue1AFinalStageCannotHaveOutgoing', model.name));
    for (const edge of model.transitions)
      if (
        edge.fromStageId === edge.toStageId ||
        !model.stages.some((stage) => stage.id === edge.fromStageId) ||
        !model.stages.some((stage) => stage.id === edge.toStageId)
      )
        issues.push(translateUi('pipelinesValue1ATransitionMustConnectTwoDifferent', model.name));
    const start = model.stages.find((stage) => stage.role === 'start');
    const reachable = new Set(start ? [start.id] : []);
    let size = -1;
    while (size !== reachable.size) {
      size = reachable.size;
      for (const edge of model.transitions)
        if (edge.active && reachable.has(edge.fromStageId)) reachable.add(edge.toStageId);
    }
    if (
      model.stages.some(
        (stage) => ['success', 'failure'].includes(stage.role) && !reachable.has(stage.id),
      )
    )
      issues.push(translateUi('pipelinesValue1BothFinalStagesMustBeReachable', model.name));
  }
  return issues;
}
