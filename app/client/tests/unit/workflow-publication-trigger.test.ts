import { expect, it } from 'vitest';
import { publicationTrigger } from '@platform/automations/application/publication-trigger';
import type { WorkflowDefinition } from '@platform/automations/application/workflows-api';

const publisher = 'cf78ee6c-5fd4-4a80-a0a3-24ac72f5ceae';
const previous = '7a37c875-fbd6-42c6-9fdb-e61c9f9063c0';

it.each(['schedule', 'field_date', 'webhook'] as const)(
  'binds %s to the current publisher without changing the loaded draft',
  (kind) => {
    const key = kind === 'webhook' ? 'webhook' : 'timer';
    const trigger: WorkflowDefinition['trigger'] = {
      kind,
      object_key: 'Item',
      config: { enabled: false, [key]: { actorId: previous, marker: 'preserved' } },
    };
    expect(publicationTrigger(trigger, publisher)).toEqual({
      ...trigger,
      config: { enabled: false, [key]: { actorId: publisher, marker: 'preserved' } },
    });
    expect(trigger.config[key]).toEqual({ actorId: previous, marker: 'preserved' });
    expect(() => publicationTrigger(trigger, undefined)).toThrow(
      expect.objectContaining({ labelKey: 'automationsSignInToSave' }),
    );
  },
);

it.each([null, [], 'invalid', false])('rejects malformed authority settings: %s', (value) => {
  const trigger: WorkflowDefinition['trigger'] = {
    kind: 'schedule',
    object_key: null,
    config: { timer: value },
  };
  expect(() => publicationTrigger(trigger, publisher)).toThrow(
    expect.objectContaining({ labelKey: 'automationsInvalidTriggerSettings' }),
  );
  expect(trigger.config['timer']).toBe(value);
});

it('does not replace the initiating principal of ordinary record events', () => {
  const trigger: WorkflowDefinition['trigger'] = {
    kind: 'update',
    object_key: 'Item',
    config: { event: { fields: ['name'] } },
  };
  expect(publicationTrigger(trigger, publisher)).toBe(trigger);
});
