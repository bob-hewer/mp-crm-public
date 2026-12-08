// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { computed, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type * as Iconify from '@iconify/vue';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import InlineFieldSession from '@core/records/views/InlineFieldSession.vue';
import PhoneEditor from '@core/fields/views/PhoneEditor.vue';
import NumberEditor from '@core/fields/views/NumberEditor.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import LongTextEditor from '@core/fields/views/LongTextEditor.vue';
import TextEditor from '@core/fields/views/TextEditor.vue';
import ArrayEditor from '@core/fields/views/ArrayEditor.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import { createPinia } from 'pinia';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { fieldsPort, recordsPort, sessionPort } from '@core/runtime/ports';
import { field, object } from './fixtures';
import ConditionValue from '@core/filters/ConditionValue.vue';
import { compileFilters, type FilterDraft } from '@core/filters/filter-draft';
import { ApiError } from '@core/http/errors';
import { factoryUiText } from '@core/i18n/message-runtime';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import { pageMessages } from '@core/ui/page-messages';
import {
  collectionPreviewContext,
  createCollectionPreview,
} from '@core/ui/collection-preview-context';

const notifications = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notifications }));

vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@iconify/vue', async (original) => ({
  ...(await original<typeof Iconify>()),
  Icon: { template: '<span />' },
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string, ...values: unknown[]) =>
      key.startsWith('apiValidation') || key === 'pageValidationTitle'
        ? factoryUiText('ru', key, ...values)
        : key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const views: VueWrapper[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.unmount());
  notifications.error.mockClear();
});
function editor(type: string, value: string, fieldKey = 'value') {
  const view = mount(InlineFieldEditor, {
    attachTo: document.body,
    props: {
      field: field(fieldKey, type),
      value,
      objectKey: 'Example',
      modelRevision: 'm1',
      quiet: true,
    },
    global: {
      plugins: [
        createRouter({
          history: createMemoryHistory(),
          routes: [{ path: '/', component: { template: '<div />' } }],
        }),
      ],
      provide: { [fieldsPort as symbol]: createFieldRuntime() },
    },
  });
  views.push(view);
  return view;
}

it('opens an authored compact long text into the same mounted textarea and keeps the draft', async () => {
  const text = 'Первая строка\nВторая строка';
  const view = mount(LongTextEditor, {
    attachTo: document.body,
    props: { field: field('description', 'long_text'), input: text, quiet: true, size: 'sm' },
    global: {
      provide: { [fieldPlacementContext as symbol]: computed(() => ({ height: 0.5 })) },
    },
  });
  views.push(view);
  const toggle = view.get('button[aria-expanded="false"]');
  const input = view.get<HTMLTextAreaElement>('textarea');
  expect(input.element.closest('[id]')?.id).toBe(toggle.attributes('aria-controls'));
  expect(toggle.text()).toContain('Первая строка');
  expect(input.isVisible()).toBe(false);
  await toggle.trigger('click');
  await flushPromises();
  expect(input.element).toBe(view.get('textarea').element);
  expect(input.isVisible()).toBe(true);
  await expect.poll(() => document.activeElement).toBe(input.element);
  const draft = `${text}\nНесохранённая строка`;
  await input.setValue(draft);
  expect(view.emitted('change')?.at(-1)).toEqual([draft]);
  await view.setProps({ input: draft });
  await toggle.trigger('click');
  await flushPromises();
  expect(view.get('textarea').element).toBe(input.element);
  expect(input.isVisible()).toBe(false);
  await toggle.trigger('click');
  await flushPromises();
  expect(input.element.value).toBe(draft);
});
it.each([
  ['url', 'https://example.com', 'https://example.com/'],
  ['email', 'alice@example.com', 'mailto:alice@example.com'],
])(
  'opens the %s link without starting an edit; the empty field area starts editing',
  async (type, value, href) => {
    const view = editor(type, value);
    expect(view.get('a').attributes('href')).toBe(href);
    (view.get('a').element as HTMLAnchorElement).focus();
    await flushPromises();
    expect(view.findComponent(InlineFieldSession).exists()).toBe(false);
    await view.get('.record-control').trigger('click');
    await flushPromises();
    expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
    expect(document.activeElement).toBe(view.get('input').element);
    expect(view.get('a').element.closest('[data-slot="trailing"]')).not.toBeNull();
    expect(view.emitted('save')).toBeUndefined();
  },
);

it('detects an international paste, changes country and masks only the national number', async () => {
  const view = mount(PhoneEditor, {
    attachTo: document.body,
    props: {
      field: field('phone', 'phone', { config: { defaultCountry: 'RU', displayFormat: 'spaced' } }),
      input: '',
    },
  });
  views.push(view);
  const input = view.get<HTMLInputElement>('input[type="tel"]');
  input.element.focus();
  await flushPromises();
  await input.setValue('+1 (213) 373-4253');
  await flushPromises();
  expect(view.emitted('change')?.at(-1)).toEqual(['+12133734253']);
  expect(view.attributes('data-phone-country')).toBe('US');
  expect((view.get('input[type="tel"]').element as HTMLInputElement).value).toBe('213 373 4253');
  expect(view.text()).toContain('+1');
});

it('detects a pasted Russian trunk prefix when the default country cannot parse that number', async () => {
  const view = mount(PhoneEditor, {
    attachTo: document.body,
    props: {
      field: field('phone', 'phone', { config: { defaultCountry: 'US', displayFormat: 'spaced' } }),
      input: '',
    },
  });
  views.push(view);
  const input = view.get<HTMLInputElement>('input[type="tel"]');
  input.element.focus();
  await flushPromises();
  await input.setValue('8 (987) 654-32-10');
  await flushPromises();
  expect(view.emitted('change')?.at(-1)).toEqual(['+79876543210']);
  expect(view.attributes('data-phone-country')).toBe('RU');
  expect((view.get('input[type="tel"]').element as HTMLInputElement).value).toBe('987 654 32 10');
});

it.each([undefined, 'RU'])(
  'keeps an incomplete country code with default %s until recognized, then accepts the national continuation',
  async (defaultCountry) => {
    const view = mount(PhoneEditor, {
      attachTo: document.body,
      props: { field: field('phone', 'phone', { config: { defaultCountry } }), input: '' },
    });
    views.push(view);
    const input = view.get<HTMLInputElement>('input[type="tel"]');
    input.element.focus();
    await flushPromises();
    await input.setValue('+');
    await flushPromises();
    expect((view.get('input[type="tel"]').element as HTMLInputElement).value).toBe('+');
    await view.setProps({ input: '+' });
    await view.get('input[type="tel"]').setValue('+4');
    await flushPromises();
    expect((view.get('input[type="tel"]').element as HTMLInputElement).value).toBe('+4');
    await view.setProps({ input: '+4' });
    await view.get('input[type="tel"]').setValue('+44');
    await view.setProps({ input: '+44' });
    await view.get('input[type="tel"]').setValue('20 7946 0018');
    await flushPromises();
    expect(view.emitted('change')?.at(-1)).toEqual(['+442079460018']);
    expect(view.attributes('data-phone-country')).toBe('GB');
  },
);

it('preserves invalid migrated phone text on mount and sanitizes only an explicit replacement', async () => {
  const view = mount(PhoneEditor, {
    props: { field: field('phone', 'phone'), input: 'call our office' },
  });
  views.push(view);
  expect((view.get('input[type="tel"]').element as HTMLInputElement).value).toBe('call our office');
  expect(view.emitted('change')).toBeUndefined();
  await view.get('input[type="tel"]').setValue('+7 (987) abc654-32-10');
  expect(view.emitted('change')?.at(-1)).toEqual(['+79876543210']);
});

it.each(['???', '+++', '123-45'])(
  'keeps the exact invalid migrated phone %s until an explicit edit',
  (input) => {
    const view = mount(PhoneEditor, { props: { field: field('phone', 'phone'), input } });
    views.push(view);
    expect((view.get('input[type="tel"]').element as HTMLInputElement).value).toBe(input);
    expect(view.emitted('change')).toBeUndefined();
  },
);

it.each(['email', 'phone'])(
  'allows an exact legacy %s literal in the query editor without changing write validation',
  async (type) => {
    const descriptor = field('contact', type);
    const metadata = { ...object([descriptor]), filterCapabilities: { dynamicValues: false } };
    const runtime = createFieldRuntime();
    const row: FilterDraft = { id: 'r', field: 'contact', op: 'eq', input: '' };
    const view = mount(ConditionValue, {
      props: { metadata, field: descriptor, modelValue: row },
      global: {
        provide: {
          [fieldsPort as symbol]: runtime,
          [sessionPort as symbol]: { coordinator: { current: () => undefined } },
        },
      },
    });
    views.push(view);
    await view.get('input').setValue(' old invalid value ');
    expect(row.input).toBe(' old invalid value ');
    expect(compileFilters([row], metadata, runtime, 'UTC', 'ru')).toEqual([
      { field: 'contact', op: 'eq', value: ' old invalid value ' },
    ]);
    expect(() =>
      runtime.resolve(descriptor).handler.fromInput(' old invalid value ', {
        field: descriptor,
        locale: 'ru',
        timeZone: 'UTC',
      }),
    ).toThrow();
  },
);

it.each([' ', '<', '"', ':', ')'])(
  'prevents the invalid email input character %s',
  async (character) => {
    const view = editor('email', 'user@example.com');
    await view.get('.record-control').trigger('click');
    await flushPromises();
    const event = new InputEvent('beforeinput', {
      data: character,
      inputType: 'insertText',
      bubbles: true,
      cancelable: true,
    });
    view.get('input').element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  },
);

it.each([
  ['email', 'user@example.com', 'broken@', 'invalidEmail'],
  ['phone', '+79876543210', '+7 123', 'invalidPhone'],
])(
  'keeps invalid %s drafts inline after Enter and blur without a notification',
  async (type, value, invalid, message) => {
    const view = editor(type, value);
    await view.get('.record-control').trigger('click');
    await flushPromises();
    const input = view.get('input');
    await input.setValue(invalid);
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(view.get('[data-field-error]').text()).toBe(message);
    expect(view.get('form').attributes('data-edit-session')).toBe('true');
    expect(input.attributes('aria-invalid')).toBe('true');
    await input.trigger('blur');
    await view.trigger('focusout', { relatedTarget: document.body });
    await flushPromises();
    expect(view.get('[data-field-error]').text()).toBe(message);
    expect(view.find('a').exists()).toBe(false);
    expect(view.emitted('save')).toBeUndefined();
    expect(notifications.error).not.toHaveBeenCalled();
  },
);

it('keeps a server-rejected email as an editable draft, then clears its inline error on correction', async () => {
  const view = editor('email', 'user@example.com', 'email');
  await view.get('.record-control').trigger('click');
  await flushPromises();
  const input = view.get('input');
  await input.setValue('rejected@example.com');
  await input.trigger('keydown', { key: 'Enter' });
  const [, , finished] = view.emitted('save')![0]!;
  (finished as (error?: unknown) => void)(
    new ApiError(422, 'VALIDATION_FAILED', 'The email value is invalid', undefined, {
      validationMessages: [{ key: 'apiValidationEmail', values: [], row: null, field: 'email' }],
    }),
  );
  await input.trigger('blur');
  await view.trigger('focusout', { relatedTarget: document.body });
  await flushPromises();
  expect(view.get('[data-field-error]').text()).toBe('Введите адрес электронной почты.');
  expect(input.attributes('aria-invalid')).toBe('true');
  expect([...pageMessages.values()]).toContainEqual(
    expect.objectContaining({
      color: 'error',
      title: 'Ошибка валидации',
      description: 'email: Введите адрес электронной почты.',
    }),
  );
  expect((input.element as HTMLInputElement).value).toBe('rejected@example.com');
  expect(view.find('a').exists()).toBe(false);
  expect(view.get('form').attributes('data-edit-session')).toBe('true');
  expect(notifications.error).not.toHaveBeenCalled();
  await input.setValue('corrected@example.com');
  expect(view.find('[data-field-error]').exists()).toBe(false);
  expect(input.attributes('aria-invalid')).toBeUndefined();
});

it.each([
  ['multi_email', 'broken@', 'invalidEmail'],
  ['multi_phone', '+7 123', 'invalidPhone'],
])(
  'keeps an invalid pending %s item inline without a notification',
  async (type, invalid, message) => {
    const view = mount(ArrayEditor, {
      props: { field: field('contacts', type), input: '[]', quiet: true },
      global: {
        provide: { [fieldsPort as symbol]: createFieldRuntime() },
        plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]],
      },
    });
    views.push(view);
    const input = view.get('[data-collection-addition] input');
    await input.setValue(invalid);
    await input.trigger('keydown', { key: 'Enter' });
    await input.trigger('blur');
    await flushPromises();
    expect(view.get('[data-field-error]').text()).toBe(message);
    expect(view.emitted('change')).toBeUndefined();
    expect(view.emitted('pending')?.at(-1)?.[0]).toMatchObject({ invalid: true });
    expect(view.find('a').exists()).toBe(false);
    expect(notifications.error).not.toHaveBeenCalled();
  },
);

function phoneTags(input: string[], rows?: Record<string, string>) {
  const preview = createCollectionPreview();
  const serialized = JSON.stringify(input);
  const view = mount(ArrayEditor, {
    attachTo: document.body,
    props: {
      field: field('phones', 'multi_phone', {
        config: { defaultCountry: 'RU', displayFormat: 'spaced' },
      }),
      input: serialized,
      controlDraft: rows ? { input: serialized, invalid: true, rows } : undefined,
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]],
      provide: {
        [fieldsPort as symbol]: createFieldRuntime(),
        [fieldPlacementContext as symbol]: computed(() => ({ collectionStyle: 'chips' })),
        [collectionPreviewContext as symbol]: preview,
      },
    },
  });
  views.push(view);
  return { view, preview };
}

it('uses the selected phone tag country for both pending and committed data', async () => {
  const { view } = phoneTags(['+79876543210']);
  view.getComponent({ name: 'SelectMenu' }).vm.$emit('update:modelValue', 'GB');
  await flushPromises();
  const input = view.get<HTMLInputElement>('[data-slot="input"]');
  input.element.focus();
  await input.setValue('2079460018');
  const expected = JSON.stringify(['+79876543210', '+442079460018']);
  expect(view.emitted('pending')?.at(-1)?.[0]).toMatchObject({ input: expected, invalid: false });
  await input.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(view.emitted('change')?.at(-1)).toEqual([expected]);
});

it('keeps an invalid phone tag draft when a different tag is removed', async () => {
  const { view } = phoneTags(['+12133734253', '+79876543210', '+442079460018'], { '1': '+7 1' });
  await view.findAll('[data-slot="itemDelete"]')[0]!.trigger('click');
  await flushPromises();
  const expected = JSON.stringify(['+79876543210', '+442079460018']);
  expect(view.emitted('change')?.at(-1)).toEqual([expected]);
  expect(view.emitted('pending')?.at(-1)?.[0]).toMatchObject({
    input: expected,
    invalid: true,
    rows: { '0': '+7 1' },
  });
});

it('limits rendered phone tag rows without removing hidden values from native edits', async () => {
  const { view, preview } = phoneTags(['+12133734253', '+79876543210', '+442079460018']);
  preview.limit.value = 2;
  await flushPromises();
  const collection = view.get('[data-collection-preview]');
  const tags = collection.findAll(':scope > [data-collection-row]');
  expect(collection.attributes('data-collection-total')).toBe('3');
  expect(tags.map((tag) => tag.isVisible())).toEqual([true, true, false]);
  expect(tags[2]!.attributes('data-disabled')).toBe('');
  expect(tags[1]!.text()).toContain('+7 987 654 32 10');
  await tags[0]!.get('[data-slot="itemDelete"]').trigger('click');
  const expected = JSON.stringify(['+79876543210', '+442079460018']);
  expect(view.emitted('change')?.at(-1)).toEqual([expected]);
  await view.setProps({ input: expected });
  preview.limit.value = undefined;
  await flushPromises();
  expect(
    collection.findAll(':scope > [data-collection-row]').map((tag) => tag.isVisible()),
  ).toEqual([true, true]);
});

it('keeps an accessible contact validation description and the invalid form input', async () => {
  const view = mount(RecordForm, {
    props: {
      descriptor: object([field('email', 'email')]),
      original: { email: 'user@example.com' },
    },
    global: {
      plugins: [createPinia()],
      provide: {
        [fieldsPort as symbol]: createFieldRuntime(),
        [recordsPort as symbol]: {},
      },
    },
  });
  views.push(view);
  const input = view.get('input');
  await input.setValue('broken@');
  expect(view.vm.collect()).toBeUndefined();
  await flushPromises();
  expect(view.get('[data-slot="error"]').text()).toBe('invalidEmail');
  expect(input.attributes('aria-invalid')).toBe('true');
  expect((input.element as HTMLInputElement).value).toBe('broken@');
  expect(notifications.error).not.toHaveBeenCalled();
});

it('maps canonical server validation reasons to ordinary form fields without resetting a draft', async () => {
  const view = mount(RecordForm, {
    props: {
      descriptor: object([field('email', 'email')]),
      original: { email: 'user@example.com' },
    },
    global: {
      plugins: [createPinia()],
      provide: {
        [fieldsPort as symbol]: createFieldRuntime(),
        [recordsPort as symbol]: {},
      },
    },
  });
  views.push(view);
  const input = view.get('input');
  await input.setValue('rejected@example.com');
  const reason = "Field 'email' must be a valid email address";
  expect(
    view.vm.reportError(
      new ApiError(422, 'VALIDATION_FAILED', reason, undefined, {
        validationReasons: [reason],
        validationMessages: [{ key: 'apiValidationEmail', values: [], row: null, field: 'email' }],
      }),
    ),
  ).toBe(true);
  await flushPromises();
  expect(view.get('[data-slot="error"]').text()).toBe('Введите адрес электронной почты.');
  expect((input.element as HTMLInputElement).value).toBe('rejected@example.com');
  expect(notifications.error).not.toHaveBeenCalled();
  await input.setValue('corrected@example.com');
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  const formReason = 'The submitted values cannot be saved together';
  expect(view.vm.reportError(new ApiError(422, 'VALIDATION_FAILED', formReason))).toBe(true);
  await flushPromises();
  expect([...pageMessages.values()]).toContainEqual(
    expect.objectContaining({
      color: 'error',
      title: 'Ошибка валидации',
      description: formReason,
    }),
  );
  expect(view.get('button[type="submit"]').attributes('aria-invalid')).toBeUndefined();
  expect(input.attributes('aria-invalid')).not.toBe('true');
  expect((input.element as HTMLInputElement).value).toBe('corrected@example.com');
  expect(notifications.error).not.toHaveBeenCalled();
});

it('shows only the full formatted phone in quiet view mode and reveals the selector on focus', async () => {
  const view = mount(PhoneEditor, {
    attachTo: document.body,
    props: {
      field: field('phone', 'phone', {
        config: { defaultCountry: 'RU', displayFormat: 'spaced' },
      }),
      input: '+79876543210',
      quiet: true,
    },
    slots: { trailing: '<button data-copy-value>Copy</button>' },
  });
  views.push(view);
  const input = view.get('input[type="tel"]');
  const element = input.element as HTMLInputElement;
  expect(element.value).toBe('+7 987 654 32 10');
  expect(input.attributes('placeholder')).toBeUndefined();
  expect(view.find('[data-phone-country-selector]').exists()).toBe(false);
  expect(view.find('[data-copy-value]').exists()).toBe(true);
  element.focus();
  await flushPromises();
  const countrySelector = view.get('[data-phone-country-selector]');
  expect(countrySelector.text()).toBe('+7');
  expect(countrySelector.element.closest('[data-slot="leading"]')).not.toBeNull();
  expect(element.value).toBe('987 654 32 10');
  element.blur();
  await flushPromises();
  expect(view.find('[data-phone-country-selector]').exists()).toBe(false);
  expect(element.value).toBe('+7 987 654 32 10');
  expect(view.emitted('change')).toBeUndefined();
});

it('preserves exact currency digits and the decimal separator while editing a masked value', async () => {
  const view = mount(NumberEditor, {
    attachTo: document.body,
    props: { field: field('price', 'currency', { config: { currency: 'RUB' } }), input: '' },
  });
  views.push(view);
  const input = view.get('input');
  input.element.focus();
  await flushPromises();
  await input.setValue('-12345678901234567,8900');
  expect(view.emitted('change')?.at(-1)).toEqual(['-12345678901234567.8900']);
  await view.setProps({ input: '-12345678901234567.8900' });
  expect(input.element.value.replace(/\s/g, ' ')).toBe('-12 345 678 901 234 567,8900');
});

it('filters integer input and retains an incomplete sign without converting an empty value to zero', async () => {
  const view = mount(NumberEditor, {
    props: { field: field('quantity', 'integer'), input: '' },
  });
  views.push(view);
  const input = view.get('input');
  expect(input.attributes('inputmode')).toBe('numeric');
  await input.setValue('-x');
  expect(input.element.value).toBe('-');
  expect(view.emitted('change')?.at(-1)).toEqual(['-']);
  await input.setValue('');
  expect(view.emitted('change')?.at(-1)).toEqual(['']);
});

it('keeps the caret beside the edited currency digit and localizes the same exact draft again', async () => {
  const view = mount(NumericInput, {
    attachTo: document.body,
    props: { mode: 'currency', locale: 'ru', modelValue: '-12345.08900' },
  });
  views.push(view);
  const element = view.get('input').element;
  element.focus();
  await flushPromises();
  const position = element.value.indexOf('5');
  element.value = element.value.slice(0, position) + '9' + element.value.slice(position);
  element.setSelectionRange(position + 1, position + 1);
  element.dispatchEvent(new InputEvent('input', { bubbles: true, data: '9' }));
  expect(element.value.slice(0, element.selectionStart!).replace(/\D/g, '')).toBe('12349');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual(['-123495.08900']);
  await view.setProps({ modelValue: '-123495.08900', locale: 'de' });
  expect(element.value).toBe('-123.495,08900');
  await view.setProps({ modelValue: '1234' });
  element.value = '1.34';
  element.setSelectionRange(2, 2);
  element.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'deleteContentForward' }),
  );
  expect(element.value).toBe('134');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual(['134']);
});

it('commits full-width digits after IME composition and keeps a lone decimal separator editable', async () => {
  const view = mount(NumericInput, { props: { mode: 'decimal', modelValue: '' } });
  views.push(view);
  const input = view.get('input').element;
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  input.value = '１２３，';
  input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  expect(view.emitted('update:modelValue')).toBeUndefined();
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual(['123.']);
  await view.get('input').setValue(',');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual(['.']);
});

it('renders the existing trailing copy slot in the editable record title', () => {
  const view = mount(TextEditor, {
    props: { field: field('name'), input: 'Record title', heading: true, quiet: true },
    slots: { trailing: '<button data-copy-value>Copy</button>' },
  });
  views.push(view);
  expect(view.get('input').element.value).toBe('Record title');
  expect(view.find('[data-copy-value]').exists()).toBe(true);
});

it('keeps the international prefix under sequential keyboard input and switches countries', async () => {
  const view = mount(PhoneEditor, {
    attachTo: document.body,
    props: {
      field: field('phone', 'phone', { config: { defaultCountry: 'RU' } }),
      input: '',
      quiet: true,
    },
  });
  views.push(view);
  const input = view.get('input[type="tel"]');
  const element = input.element as HTMLInputElement;
  element.focus();
  await flushPromises();

  for (const character of '+442079460018') {
    const offset = element.selectionStart ?? element.value.length;
    element.value = element.value.slice(0, offset) + character + element.value.slice(offset);
    element.setSelectionRange(offset + 1, offset + 1);
    await input.trigger('input');
    const value = view.emitted('change')?.at(-1)?.[0];
    if (typeof value === 'string') await view.setProps({ input: value });
    await flushPromises();
    if (character === '+') {
      expect(element.value).toBe('+');
      expect(element.selectionStart).toBe(1);
    }
  }

  expect(view.emitted('change')?.at(-1)).toEqual(['+442079460018']);
  expect(view.attributes('data-phone-country')).toBe('GB');
});
