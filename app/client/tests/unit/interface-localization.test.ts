// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import { describe, expect, it } from 'vitest';
import { factoryLabels } from '@core/i18n/factory-labels';
import { createUiTranslator } from '@core/i18n/message-runtime';
import {
  executionStatusLabel,
  fieldTextForLocale,
  provideUiText,
  translateUi,
} from '@core/i18n/ui-text';
import { ApiError } from '@core/http/errors';
import {
  localizedValidationReason,
  publicErrorDescription,
} from '@core/ui/notification-diagnostics';
import AuthPage from '@platform/auth/views/AuthPage.vue';
import {
  humanDescriptor,
  humanKinds,
  humanText,
} from '@platform/automations/application/human-field';
import { humanFieldSchema } from '@platform/automations/application/human-tasks-api';
import { newPipeline } from '@core/pipelines/pipeline-editing';

describe('interface translations', () => {
  it('localizes a generated workflow prompt without changing its submitted values', () => {
    const field = humanFieldSchema.parse({
      key: 'conflict',
      label: 'Выберите изменение расписания',
      labelKey: 'workflowScheduleChooseChange',
      kind: 'choice',
      options: ['move', '2027-01-02T09:00:00Z'],
      optionLabelKeys: { move: 'recordsShiftInterval' },
    });
    const en = (key: string) => factoryLabels.en.common[key] ?? key;
    const overridden = (key: string) =>
      key === 'recordsShiftInterval' ? 'Reschedule this interval' : en(key);
    expect(humanText(field.label, field.labelKey, en)).toBe('Choose a schedule change');
    expect(humanText('Authored title', undefined, en)).toBe('Authored title');
    expect(humanDescriptor(field, overridden).config['options']).toEqual([
      { key: 'move', label: 'Reschedule this interval' },
      { key: '2027-01-02T09:00:00Z', label: '2027-01-02T09:00:00Z' },
    ]);
  });

  it('updates rendered attributes, application formatters, and parameter order with the active locale', async () => {
    const locale = ref<'en' | 'ru'>('en');
    const custom: Record<string, string> = {
      example: '{value2} / {value1}',
      app: 'Studio CRM',
      'queue.outcome.checkpoint': 'Saved state',
    };
    const root = mount(
      defineComponent({
        setup() {
          provideUiText(createUiTranslator(locale, (key) => custom[key]));
          return () => h(AuthPage);
        },
      }),
    );
    try {
      expect(root.get('section').attributes('aria-label')).toBe('Sign in to Studio CRM');
      expect(root.get('a.login-brand').text()).toBe('Studio CRM');
      expect(executionStatusLabel('waiting')).toBe('Waiting');
      expect(executionStatusLabel('checkpoint')).toBe('Saved state');
      expect(executionStatusLabel('older_wire_status')).toBe('Unknown status');
      expect(newPipeline(2).stages.map(({ label }) => label)).toEqual([
        'New',
        'In progress',
        'Completed',
        'Cancelled',
      ]);
      expect(humanKinds().find(([key]) => key === 'short_text')?.[1]).toBe('Text');
      expect(translateUi('example', 'A', '$1')).toBe('$1 / A');
      expect(translateUi('unknown.{value1}', '$1')).toBe('unknown.$1');
      expect(fieldTextForLocale('ru', 'unknown.{value1}', '$1')).toBe('unknown.$1');
      const error = new ApiError(422, 'VALIDATION_FAILED', 'internal diagnostic', undefined, {
        validationMessage: { key: 'importErrorInteger', values: [], row: 3, field: 'count' },
      });
      expect(localizedValidationReason(error)).toBe(
        'Row 3, field count. This field requires an integer.',
      );
      const integerIssue = new ApiError(
        422,
        'VALIDATION_FAILED',
        'internal diagnostic',
        undefined,
        {
          validationMessages: [
            { key: 'apiValidationInteger', values: [], row: null, field: 'count' },
          ],
        },
      );
      expect(publicErrorDescription(integerIssue)).toBe('count: Enter an integer.');
      locale.value = 'ru';
      await nextTick();
      expect(root.get('section').attributes('aria-label')).toBe('Авторизация Studio CRM');
      custom['pipelinesStageNew'] = 'Ожидает обработки';
      expect(executionStatusLabel('waiting')).toBe('Ожидает');
      expect(newPipeline(2).name).toBe('Пайплайн 2');
      expect(newPipeline(2).stages[0]?.label).toBe('Ожидает обработки');
      expect(humanKinds().find(([key]) => key === 'short_text')?.[1]).toBe('Текст');
      expect(localizedValidationReason(error)).toBe(
        'Строка 3, поле count. Для этого поля требуется целое число.',
      );
      expect(publicErrorDescription(integerIssue)).toBe('count: Введите целое число.');
      custom['apiValidationInteger'] = 'Переопределённая подсказка.';
      expect(publicErrorDescription(integerIssue)).toBe('count: Переопределённая подсказка.');
      const unclassified = new ApiError(422, 'VALIDATION_FAILED', 'internal diagnostic');
      expect(publicErrorDescription(unclassified)).toBe(
        factoryLabels.ru.common['error.W201.description'],
      );
    } finally {
      root.unmount();
    }
  });

  it('restores the latest live provider when an overlapping scope is disposed', () => {
    const mountProvider = (label: string) =>
      mount(
        defineComponent({
          setup() {
            provideUiText(
              () => label,
              () => 'en',
            );
            return () => h('div');
          },
        }),
      );
    const first = mountProvider('First');
    try {
      const second = mountProvider('Second');
      try {
        expect(translateUi('app')).toBe('Second');
      } finally {
        second.unmount();
      }
      expect(translateUi('app')).toBe('First');
    } finally {
      first.unmount();
    }
    expect(translateUi('app')).toBe(factoryLabels.ru.common['app']);
  });
});
