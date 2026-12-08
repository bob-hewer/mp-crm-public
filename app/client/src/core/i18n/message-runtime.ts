import { onScopeDispose, watch, type Ref } from 'vue';
import { createI18n } from 'vue-i18n';
import { factoryLabels } from './factory-labels';

export type TranslateUi = (key: string, ...values: unknown[]) => string;

function createRuntime(override?: (key: string) => string | undefined) {
  return createI18n({
    legacy: false,
    globalInjection: false,
    locale: 'ru',
    fallbackLocale: false,
    warnHtmlMessage: false, // Interpolation output is rendered as text.
    messages: { en: factoryLabels.en.common, ru: factoryLabels.ru.common },
    messageResolver(messages, key) {
      const projected = override?.(key);
      if (projected !== undefined) return projected;
      if (typeof messages !== 'object' || messages === null || !Object.hasOwn(messages, key))
        return null;
      const pattern = (messages as Record<string, unknown>)[key];
      return typeof pattern === 'string' ? pattern : null;
    },
  });
}

type Runtime = ReturnType<typeof createRuntime>['global'];
const factory = createRuntime().global;

function renderMessage(
  runtime: Runtime,
  pattern: string,
  readValue: (parameter: string) => string | undefined,
): string {
  const values: string[] = [];
  // Only supplied CRM parameters become Vue I18n list slots. The rest of the
  // resource is plain text, including workflow syntax and unused placeholders.
  const message = pattern.replace(
    /\{(\w+)\}|[\\{}@|\r\u2028\u2029]/g,
    (token: string, parameter: string | undefined) => {
      const value = parameter === undefined ? undefined : readValue(parameter);
      if (value !== undefined) return '{' + (values.push(value) - 1) + '}';
      return token.replace(/[\\{}@|\r\u2028\u2029]/g, (character) => {
        const code = character.charCodeAt(0).toString(16).padStart(4, '0');
        return "{'\\u" + code + "'}";
      });
    },
  );
  return values.length ? runtime.rt(message, values) : pattern;
}

function positional(runtime: Runtime, pattern: string, values: readonly unknown[]): string {
  if (!values.length) return pattern;
  return renderMessage(runtime, pattern, (parameter) => {
    const position = /^value([1-9]\d*)$/.exec(parameter);
    if (!position) return;
    const index = Number(position[1]) - 1;
    return index < values.length ? String(values[index]) : undefined;
  });
}

export function createUiTranslator(
  locale: Ref<string>,
  override: (key: string) => string | undefined,
): TranslateUi {
  const i18n = createRuntime(override);
  const runtime = i18n.global;
  watch(
    locale,
    (value) => {
      runtime.locale.value = value.startsWith('ru') ? 'ru' : 'en';
    },
    { immediate: true, flush: 'sync' },
  );
  onScopeDispose(i18n.dispose);
  return (key, ...values) => {
    const pattern = runtime.tm(key);
    return positional(runtime, typeof pattern === 'string' ? pattern : key, values);
  };
}

export function factoryUiText(language: string, key: string, ...values: unknown[]): string {
  const messages = factory.getLocaleMessage(language === 'ru' ? 'ru' : 'en');
  const pattern = Object.hasOwn(messages, key) ? messages[key]! : key;
  return positional(factory, pattern, values);
}

export function formatNamedUiMessage(pattern: string, values: Readonly<Record<string, string>>) {
  if (!Object.keys(values).length) return pattern;
  return renderMessage(factory, pattern, (parameter) =>
    Object.hasOwn(values, parameter) ? values[parameter] : undefined,
  );
}
