import { LocalizedError } from '@core/i18n/localized-error';
import type { WorkflowDefinition } from './workflows-api';

/** Execution authority is the authenticated publisher, never a UI-selected account. */
export function publicationTrigger(
  trigger: WorkflowDefinition['trigger'],
  publisherId: string | undefined,
): WorkflowDefinition['trigger'] {
  const key = ['schedule', 'field_date'].includes(trigger.kind)
    ? 'timer'
    : trigger.kind === 'webhook'
      ? 'webhook'
      : undefined;
  if (!key) return trigger;
  if (!publisherId) throw new LocalizedError('automationsSignInToSave');
  const value = trigger.config[key];
  if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value)))
    throw new LocalizedError('automationsInvalidTriggerSettings');
  return {
    ...trigger,
    config: { ...trigger.config, [key]: { ...value, actorId: publisherId } },
  };
}
