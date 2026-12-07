import { inject, onScopeDispose, provide, shallowRef, type InjectionKey } from 'vue';
import { factoryUiText, type TranslateUi } from './message-runtime';

type UiTextProvider = { translate: TranslateUi; locale?: () => string };
const providers: UiTextProvider[] = [];
const active = shallowRef<UiTextProvider>();
const textPort: InjectionKey<TranslateUi> = Symbol('uiText');

/** Resolve UI labels in non-component formatters and validation messages. */
export const translateUi: TranslateUi = (key, ...values) =>
  active.value?.translate(key, ...values) ?? factoryUiText('ru', key, ...values);

const executionStatusKeys: Readonly<Record<string, string>> = {
  queued: 'queue.queued',
  running: 'queue.running',
  waiting: 'automationsWaiting',
  succeeded: 'automationsSucceeded',
  failed: 'queue.failed',
  cancelled: 'automationsCancelled',
  skipped: 'automationsSkipped',
  pending: 'automationsPending',
  lease_expired: 'queue.outcome.leaseExpired',
  budget_reduced: 'queue.outcome.budgetReduced',
  checkpoint: 'queue.outcome.checkpoint',
  retry: 'queue.outcome.retry',
};

export function executionStatusLabel(status: string): string {
  return Object.hasOwn(executionStatusKeys, status)
    ? translateUi(executionStatusKeys[status]!)
    : translateUi('queue.outcome.unknown');
}

export function fieldTextForLocale(locale: string, key: string, ...values: unknown[]): string {
  const language = locale.split('-')[0];
  if (language === active.value?.locale?.().split('-')[0]) return translateUi(key, ...values);
  return factoryUiText(language ?? 'en', key, ...values);
}

export function provideUiText(translate: TranslateUi, locale?: () => string) {
  const provider = { translate, locale };
  providers.push(provider);
  active.value = provider;
  provide(textPort, translate);
  onScopeDispose(() => {
    providers.splice(providers.indexOf(provider), 1);
    if (active.value === provider) active.value = providers.at(-1);
  });
}

export function useUiText(): TranslateUi {
  return inject(textPort, translateUi);
}
