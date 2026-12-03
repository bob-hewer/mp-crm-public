import { inject, onScopeDispose, provide, shallowRef, type InjectionKey } from 'vue';
import { factoryLabels } from './factory-labels';

type Translate = (key: string) => string;
type Format = (key: string, ...values: unknown[]) => string;
const factory: Translate = (key) => factoryLabels.ru.common[key] ?? key;
const active = shallowRef<Translate>(factory);
let currentLocale: (() => string) | undefined;
const textPort: InjectionKey<Format> = Symbol('uiText');

function format(translate: Translate, key: string, values: readonly unknown[]): string {
  const pattern = translate(key);
  if (!values.length) return pattern;
  return pattern.replace(/\{value([1-9]\d*)\}/g, (original: string, index: string) => {
    const position = Number(index) - 1;
    return position < values.length ? String(values[position]) : original;
  });
}

/** Resolve UI labels in non-component formatters and validation messages. */
export const translateUi: Format = (key, ...values) => format(active.value, key, values);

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
  if (language === currentLocale?.().split('-')[0]) return translateUi(key, ...values);
  const common = (language === 'ru' ? factoryLabels.ru : factoryLabels.en).common;
  return format((key) => common[key] ?? key, key, values);
}

export function provideUiText(translate: Translate, locale?: () => string) {
  currentLocale = locale;
  active.value = translate;
  provide(textPort, (key, ...values) => format(translate, key, values));
  onScopeDispose(() => {
    if (active.value === translate) {
      active.value = factory;
      currentLocale = undefined;
    }
  });
}

export function useUiText(): Format {
  return inject(textPort, translateUi);
}
