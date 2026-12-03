import { describe, expect, it, vi } from 'vitest';
import { PipelineInputs } from '../../src/core/pipelines/pipeline-inputs';
import { ApiError } from '../../src/core/http/errors';
import { newPipeline, pipelineIssues } from '../../src/core/pipelines/pipeline-editing';

const requirement = () =>
  new ApiError(422, 'PIPELINE_REQUIREMENTS', 'Raw server message', undefined, {
    fields: ['amount'],
  });
describe('pipeline input coordination', () => {
  it('keeps transition and other edits atomic until the requested inputs are supplied', async () => {
    const inputs = new PipelineInputs();
    const operation = vi.fn().mockRejectedValueOnce(requirement()).mockResolvedValue('committed');
    const pending = inputs.execute(
      'Deal',
      'one',
      { status: 'completed', name: 'Контракт' },
      operation,
    );
    await Promise.resolve();
    expect(operation).toHaveBeenCalledTimes(1);
    expect(inputs.current.value?.fields).toEqual(['amount']);
    expect(inputs.current.value?.message).toBe('Заполните обязательные поля перехода.');
    inputs.current.value!.complete({ amount: '1200.00' });
    expect(await pending).toBe('committed');
    expect(operation).toHaveBeenLastCalledWith({
      status: 'completed',
      name: 'Контракт',
      amount: '1200.00',
    });
    expect(inputs.current.value).toBeUndefined();
  });
  it('lets the user replace an original proposed value with its persisted baseline', async () => {
    const inputs = new PipelineInputs();
    const operation = vi.fn().mockRejectedValueOnce(requirement()).mockResolvedValue('committed');
    const pending = inputs.execute('Deal', 'one', { status: 'completed', amount: '5' }, operation);
    await Promise.resolve();
    inputs.current.value!.complete({ amount: '10' });
    await pending;
    expect(operation).toHaveBeenLastCalledWith({ status: 'completed', amount: '10' });
  });
  it('cancels queued commands without retrying writes', async () => {
    const inputs = new PipelineInputs();
    const first = vi.fn().mockRejectedValue(requirement());
    const second = vi.fn().mockRejectedValue(requirement());
    const pending = Promise.allSettled([
      inputs.execute('Deal', 'one', {}, first),
      inputs.execute('Deal', 'two', {}, second),
    ]);
    await Promise.resolve();
    expect(inputs.current.value?.recordId).toBe('one');
    inputs.cancelAll();
    const results = await pending;
    expect(
      results.every(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof DOMException &&
          result.reason.name === 'AbortError',
      ),
    ).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(inputs.current.value).toBeUndefined();
  });
  it('never prompts or retries a version conflict or authorization error', async () => {
    for (const error of [
      new ApiError(409, 'CONFLICT', 'Changed'),
      new ApiError(403, 'AUTHORIZATION_DENIED', 'Denied'),
    ]) {
      const inputs = new PipelineInputs();
      const operation = vi.fn().mockRejectedValue(error);
      await expect(inputs.execute('Deal', 'one', {}, operation)).rejects.toBe(error);
      expect(operation).toHaveBeenCalledTimes(1);
      expect(inputs.current.value).toBeUndefined();
    }
  });
});
describe('pipeline authoring invariants', () => {
  it('creates protected required roles and independent values for different models', () => {
    const first = newPipeline(1);
    first.isDefault = true;
    const second = newPipeline(2);
    expect(pipelineIssues([first, second])).toEqual([]);
    expect(first.protectedStageIds).toHaveLength(3);
    expect(
      first.stages.some((stage) => second.stages.some((other) => stage.key === other.key)),
    ).toBe(false);
  });
  it('rejects loss of a required terminal transition and ambiguous defaults', () => {
    const first = newPipeline(1);
    first.isDefault = true;
    const success = first.stages.find((stage) => stage.role === 'success')!;
    first.transitions = first.transitions.filter((edge) => edge.toStageId !== success.id);
    expect(pipelineIssues([first]).some((issue) => issue.includes(success.label))).toBe(true);
    const second = newPipeline(2);
    second.isDefault = true;
    expect(pipelineIssues([first, second]).some((issue) => issue.includes('по умолчанию'))).toBe(
      true,
    );
  });
});
