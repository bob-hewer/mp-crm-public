import { describe, expect, it } from 'vitest';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { selectedColumnRule, setColumnRule } from '@core/pipelines/column-rules';

describe('column rules', () => {
  it('preserves requirements and edge identity when an outgoing transition is disabled and re-enabled', () => {
    const model = newPipeline(1);
    const stage = model.stages[0]!;
    const edge = model.transitions[0]!;
    edge.requiredFields = ['url'];
    const before = structuredClone(model.transitions);
    const targets = selectedColumnRule(model, stage, 'transitions');
    setColumnRule(
      model,
      stage,
      'transitions',
      targets.filter((id) => id !== edge.toStageId),
    );
    expect(edge.active).toBe(false);
    setColumnRule(model, stage, 'transitions', targets);
    expect(model.transitions).toEqual(before);
  });
  it('keeps entry fields, exit fields and automations independent', () => {
    const model = newPipeline(1);
    const stage = model.stages[1]!;
    setColumnRule(model, stage, 'requiredFields', ['date']);
    setColumnRule(model, stage, 'exitRequiredFields', ['url']);
    setColumnRule(model, stage, 'exitWorkflowIds', ['send']);
    expect(selectedColumnRule(model, stage, 'requiredFields')).toEqual(['date']);
    expect(selectedColumnRule(model, stage, 'exitRequiredFields')).toEqual(['url']);
    expect(selectedColumnRule(model, stage, 'workflowIds')).toEqual([]);
  });
});
