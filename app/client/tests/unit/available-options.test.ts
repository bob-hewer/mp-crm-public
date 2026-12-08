// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { computed, defineComponent, h, provide, reactive, ref } from 'vue';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import TableRecordField from '@core/records/views/TableRecordField.vue';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import EnumValue from '@core/fields/views/EnumValue.vue';
import MultiEnumEditor from '@core/fields/views/MultiEnumEditor.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import TextEditor from '@core/fields/views/TextEditor.vue';
import ArrayEditor from '@core/fields/views/ArrayEditor.vue';
import LongTextEditor from '@core/fields/views/LongTextEditor.vue';
import PipelineInputsDialog from '@core/pipelines/PipelineInputsDialog.vue';
import { PipelineInputs, pipelineInputsPort } from '@core/pipelines/pipeline-inputs';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { EnumHandler } from '@core/fields/handlers/enum-handler';
import { ArrayHandler } from '@core/fields/handlers/array-handler';
import {
  OptionsApi,
  optionsPort,
  type AvailableOptions,
  type OptionResolveRequest,
} from '@core/fields/options-api';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { fieldsPort, metadataPort, recordsPort } from '@core/runtime/ports';
import type { IHttpClient } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import type { RecordEnvelope } from '@core/records/contracts';
import { invalidateRecords } from '@core/query/invalidation';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    enumLabel: (_object: string | undefined, _field: string, _key: string, label: string) => label,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
beforeEach(() => setActivePinia(createPinia()));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));

const closers: (() => void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) close();
  await flushPromises();
});
const known = [
  {
    id: crypto.randomUUID(),
    key: 'old',
    label: 'Прежний',
    active: false,
    color: '#112233',
    order: -1,
  },
  { id: crypto.randomUUID(), key: 'a', label: 'Первый', active: true, color: '#334455', order: 0 },
  { id: crypto.randomUUID(), key: 'b', label: 'Второй', active: true, color: '#556677', order: 1 },
];
const sourceId = crypto.randomUUID();
function choice(type = 'enum') {
  return field('choice', type, {
    config: {
      options: known,
      optionSource: { kind: 'catalog', catalogId: sourceId },
      optionRules: [
        {
          input: 'current',
          conditions: [{ field: 'country', op: 'eq', value: 'B' }],
          optionKeys: ['b'],
        },
      ],
    },
  });
}
function result(keys = ['a'], selected: string[] = [], related: string[] = []): AvailableOptions {
  const item = (key: string) => {
    const option = known.find((item) => item.key === key)!;
    return {
      key,
      label: option.label,
      order: option.order,
      active: option.active,
      selectable: keys.includes(key),
      color: option.color,
      icon: null,
      description: null,
      itemId: option.id,
      catalogId: sourceId,
    };
  };
  return {
    sourceRevision: 'source-1',
    contextRevision: crypto.randomUUID(),
    items: keys.map(item),
    selected: selected.map(item),
    dependencies: { current: ['country'], persisted: [], related },
  };
}
function fixture(
  resolve: (request: OptionResolveRequest) => Promise<AvailableOptions> = async () => result(),
) {
  const calls: OptionResolveRequest[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      expect(path).toBe('/api/options/WorkItem/choice/resolve');
      expect(options?.method).toBe('POST');
      const body = options!.body as OptionResolveRequest;
      calls.push(body);
      return decoder.parse(await resolve(body));
    },
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  void router.push('/');
  closers.push(() => router.options.history.destroy());
  const registry = {
    resolve: (descriptor: ReturnType<typeof field>) => ({
      ...runtime.resolve(descriptor),
      ...(descriptor.resultType === 'enum'
        ? { handler: new EnumHandler(), edit: EnumEditor, read: EnumValue }
        : descriptor.resultType === 'multi_enum'
          ? { handler: new ArrayHandler(), edit: MultiEnumEditor }
          : descriptor.resultType === 'string_array'
            ? { handler: new ArrayHandler(), edit: ArrayEditor }
            : { edit: TextEditor }),
    }),
  };
  const global = {
    plugins: [
      createPinia(),
      router,
      [VueQueryPlugin, { queryClient: cache }] as [
        typeof VueQueryPlugin,
        { queryClient: QueryClient },
      ],
    ],
    provide: {
      [optionsPort as symbol]: new OptionsApi(http),
      [recordsPort as symbol]: {},
      [fieldsPort as symbol]: registry,
    },
  };
  closers.push(() => cache.clear());
  return { global, calls, cache };
}
async function menu(view: ReturnType<typeof mount>, label = 'choice') {
  const selector = `[role="combobox"][aria-label^="${label}"], button[aria-haspopup="listbox"][aria-label^="${label}"]`;
  const trigger = () => view.get<HTMLInputElement | HTMLButtonElement>(selector);
  await expect.poll(() => trigger().element.disabled).toBe(false);
  trigger().element.focus();
  if (trigger().element instanceof HTMLButtonElement) await trigger().trigger('click');
  const items = () => {
    const id = trigger().attributes('aria-controls') ?? '';
    return [
      ...(document.getElementById(id)?.querySelectorAll<HTMLElement>('[role="option"]') ?? []),
    ];
  };
  await expect.poll(() => items().length).toBeGreaterThan(0);
  return items();
}
function mountEditor(
  props: Parameters<typeof choice>[0] | undefined = undefined,
  extra: Record<string, unknown> = {},
  resolve?: (request: OptionResolveRequest) => Promise<AvailableOptions>,
) {
  const setup = fixture(resolve);
  const view = mount(props === 'multi_enum' ? MultiEnumEditor : EnumEditor, {
    attachTo: document.body,
    global: setup.global,
    props: {
      field: choice(props),
      input: props === 'multi_enum' ? '["old"]' : 'old',
      objectKey: 'WorkItem',
      modelRevision: 'model-revision',
      pills: true,
      ...extra,
    },
  });
  closers.push(() => view.unmount());
  return { ...setup, view };
}

describe('shared available options in real controls', () => {
  it.each(['enum', 'multi_enum'])(
    'keeps a dormant %s selection styled without a false historical warning or HTTP read',
    async (type) => {
      const { view, calls } = mountEditor(type, { dormant: true, quiet: true });
      await flushPromises();
      expect(calls).toHaveLength(0);
      expect(view.text()).not.toContain('недоступно');
      expect(view.find('[role="status"]').exists()).toBe(false);
      if (type === 'multi_enum') {
        expect(view.get('[data-slot="item"]').text()).toContain('Прежний');
      } else {
        expect(view.getComponent(OptionPill).props()).toMatchObject({
          label: 'Прежний',
          color: '#112233',
        });
      }
      expect(view.emitted('change')).toBeUndefined();
    },
  );

  it('waits for authoritative choices before warning, retaining the selected pill while pending', async () => {
    let finish!: (value: AvailableOptions) => void;
    const { view, calls } = mountEditor(
      undefined,
      { input: 'a', dormant: true, quiet: true },
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await flushPromises();
    expect(calls).toHaveLength(0);
    await view.setProps({ dormant: false });
    await flushPromises();
    expect(calls).toHaveLength(1);
    expect(view.getComponent(OptionPill).props()).toMatchObject({
      label: 'Первый',
      color: '#334455',
    });
    expect(view.find('[role="status"]').exists()).toBe(false);
    expect(view.get('[role="combobox"][aria-label^="choice"]').attributes('aria-busy')).toBe(
      'true',
    );
    finish(result(['a']));
    await flushPromises();
    expect(view.find('[role="status"]').exists()).toBe(false);
    expect(
      view.get('[role="combobox"][aria-label^="choice"]').attributes('aria-busy'),
    ).toBeUndefined();
    expect(view.emitted('change')).toBeUndefined();
  });

  it('marks a retained selection historical only after the server confirms no selectable targets', async () => {
    let finish!: (value: AvailableOptions) => void;
    const { view } = mountEditor(
      undefined,
      { input: 'a' },
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await flushPromises();
    expect(view.find('[role="status"]').exists()).toBe(false);
    finish(result([], ['a']));
    await flushPromises();
    expect(view.get('[role="status"]').text()).toContain('недоступно для нового выбора');
    const items = await menu(view);
    expect(
      items.find((item) => item.textContent?.includes('Первый'))?.hasAttribute('data-disabled'),
    ).toBe(true);
    expect(view.emitted('change')).toBeUndefined();
  });

  it('retains a historical identity and label while forbidding its re-selection; filters include all identities', async () => {
    const { view, calls } = mountEditor(undefined, {}, async () => result(['a'], ['old']));
    await flushPromises();
    expect(view.text()).toContain('Прежний');
    expect(view.text()).toContain('недоступно для нового выбора');
    const items = await menu(view);
    const old = items.find((item) => item.textContent?.includes('Прежний'))!;
    expect(old.hasAttribute('data-disabled')).toBe(true);
    old.click();
    await flushPromises();
    expect(view.emitted('change')).toBeUndefined();
    const before = calls.length;
    await view.setProps({ optionsPurpose: 'filter' });
    await vi.waitFor(() => {
      const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
        item.textContent?.includes('Прежний'),
      );
      expect(item).toBeDefined();
      expect(item?.hasAttribute('data-disabled')).not.toBe(true);
    });
    expect(calls).toHaveLength(before);
    expect(view.emitted('change')).toBeUndefined();
  });

  it('uses the current create draft and ignores a late response from an older dependency value', async () => {
    let first: ((value: AvailableOptions) => void) | undefined;
    const setup = fixture(async (request) =>
      request.values?.['country'] === 'B'
        ? result(['b'])
        : new Promise((resolve) => {
            first = resolve;
          }),
    );
    const metadata = object([field('country'), choice()]);
    const view = mount(RecordForm, {
      attachTo: document.body,
      global: setup.global,
      props: { descriptor: metadata },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    expect(setup.calls).toHaveLength(1);
    await view.get('input[aria-label="country"]').setValue('B');
    await flushPromises();
    expect(setup.calls.at(-1)?.values?.['country']).toBe('B');
    first!(result(['a']));
    await flushPromises();
    const labels = (await menu(view)).map((item) => item.textContent);
    expect(labels.join()).toContain('Второй');
    expect(labels.join()).not.toContain('Первый');
    expect(view.emitted('save')).toBeUndefined();
  });

  it('passes the draft identity without echoing reserved generated values as writable fields', async () => {
    const setup = fixture();
    const option = choice();
    option.config['optionRules'] = [
      { conditions: [{ field: 'serial', op: 'eq', value: '000001' }], optionKeys: ['a'] },
    ];
    const model = object([
      field('serial', 'auto_number', { writable: false, uiEditable: false }),
      option,
    ]);
    const draftRecordId = crypto.randomUUID();
    const view = mount(RecordForm, {
      global: setup.global,
      props: {
        descriptor: model,
        draftRecordId,
        generatedDraft: { values: { serial: '000001' }, expressionNumbers: {} },
        draftPending: true,
      },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    expect(setup.calls).toEqual([]);
    await view.setProps({ draftPending: false });
    await flushPromises();
    expect(setup.calls).toHaveLength(1);
    expect(setup.calls[0]?.draftRecordId).toBe(draftRecordId);
    expect(setup.calls[0]?.values).not.toHaveProperty('serial');
  });

  it('deduplicates identical mounted choices and refreshes only declared related dependencies', async () => {
    const setup = fixture(async () => result(['a'], ['old'], ['Company']));
    const metadata = object([field('country'), choice()]);
    const current = reactive({ country: 'B', choice: 'old' });
    const host = defineComponent({
      setup() {
        provide(fieldRuleContext, {
          fields: computed(() => metadata.fields),
          metadata: computed(() => metadata),
          values: computed(() => current),
          persisted: computed(() => ({ country: 'A', choice: 'old' })),
        });
        return () =>
          h(
            'div',
            [1, 2].map((id) =>
              h(EnumEditor, {
                key: id,
                field: choice(),
                input: 'old',
                objectKey: metadata.key,
                modelRevision: metadata.modelRevision,
              }),
            ),
          );
      },
    });
    const view = mount(host, { global: setup.global });
    closers.push(() => view.unmount());
    await flushPromises();
    expect(setup.calls).toHaveLength(1);
    await invalidateRecords(setup.cache, { Unrelated: null });
    expect(setup.calls).toHaveLength(1);
    await invalidateRecords(setup.cache, { Company: null });
    await flushPromises();
    expect(setup.calls).toHaveLength(2);
    current.country = 'A';
    await flushPromises();
    expect(setup.calls).toHaveLength(3);
    expect(setup.calls.at(-1)?.values).toEqual({});
  });

  it('keeps a multi-enum historical member while offering only allowed additions', async () => {
    const { view } = mountEditor('multi_enum', {}, async () => result(['b'], ['old']));
    await flushPromises();
    const input = view.get('[role=combobox]');
    expect(view.get('[data-slot=itemText]').text()).toBe('Прежний');
    await input.trigger('click');
    const items = () => [...document.querySelectorAll<HTMLElement>('[role=option]')];
    await expect
      .poll(() => items().map((option) => option.textContent?.trim()))
      .toContain('Второй');
    expect(
      items().some(
        (item) => item.textContent?.includes('Первый') || item.textContent?.includes('Прежний'),
      ),
    ).toBe(false);
    items()
      .find((item) => item.textContent?.includes('Второй'))!
      .click();
    await flushPromises();
    expect(view.emitted('change')?.at(-1)).toEqual(['["old","b"]']);
  });

  it('preserves row order while replacing one multi-enum member', async () => {
    const { view } = mountEditor('multi_enum', {
      pills: false,
      input: '["a","old"]',
      optionsPurpose: 'default',
    });
    const row = view.get('[data-collection-row]');
    const trigger = row.get<HTMLButtonElement>('[role="combobox"]');
    await trigger.trigger('click');
    const items = document.getElementById(trigger.attributes('aria-controls')!);
    expect(items?.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(
      'Первый',
    );
    const next = [...(items?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find((item) =>
      item.textContent?.includes('Второй'),
    );
    expect(next?.hasAttribute('data-disabled')).toBe(false);
    next!.click();
    await flushPromises();
    expect(view.emitted('change')?.at(-1)).toEqual(['["b","old"]']);
  });

  it('fails closed on resolver denial without clearing a persisted value', async () => {
    const { view } = mountEditor(undefined, {}, async () => {
      throw new ApiError(403, 'AUTHORIZATION_DENIED', 'Нет доступа к вариантам');
    });
    await flushPromises();
    expect(useNotificationHistory().entries.at(0)?.description).toBe(
      'У вас нет прав для выполнения этого действия.',
    );
    expect(view.text()).not.toContain('Нет доступа к вариантам');
    expect(
      view.get('[role="combobox"][aria-label^="choice"]').attributes('disabled'),
    ).toBeDefined();
    expect(view.text()).toContain('Прежний');
    expect(view.find('[role="status"]').exists()).toBe(false);
    expect(view.emitted('change')).toBeUndefined();
  });

  it('does not load record choices for a read-only control', async () => {
    const { view, calls } = mountEditor(undefined, { disabled: true });
    await flushPromises();
    expect(calls).toHaveLength(0);
    expect(view.text()).toContain('Прежний');
  });

  it('keeps an inactive default visible without permitting a new inactive default assignment', async () => {
    const { view, calls } = mountEditor(undefined, { optionsPurpose: 'default' });
    await flushPromises();
    expect(calls).toHaveLength(0);
    const items = await menu(view);
    expect(
      items.find((item) => item.textContent?.includes('Прежний'))?.hasAttribute('data-disabled'),
    ).toBe(true);
    expect(
      items.find((item) => item.textContent?.includes('Второй'))?.hasAttribute('data-disabled'),
    ).not.toBe(true);
    expect(view.emitted('change')).toBeUndefined();
  });

  it('uses the actual table field and record version rather than a separate enum editor path', async () => {
    const setup = fixture(async () => result(['a'], ['old']));
    const descriptor = choice();
    const metadata = object([field('country'), descriptor]);
    const record: RecordEnvelope = {
      objectKey: metadata.key,
      id: crypto.randomUUID(),
      version: 7,
      values: { country: 'B', choice: 'old' },
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    };
    const view = mount(RecordDraftScope, {
      global: setup.global,
      attachTo: document.body,
      props: { metadata, record },
      slots: { default: () => h(TableRecordField, { metadata, record, field: descriptor }) },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    expect(setup.calls).toHaveLength(0);
    view.get<HTMLButtonElement>('button[aria-label="choice"]').element.focus();
    await flushPromises();
    const editor = view.get<HTMLButtonElement>('[role="combobox"][aria-label^="choice"]');
    expect(document.activeElement).toBe(editor.element);
    expect(setup.calls.at(-1)).toMatchObject({ recordId: record.id, expectedVersion: 7 });
    expect(view.emitted('dirty')?.at(-1)).toEqual([false]);
  });

  it('inserts a suggestion label and still accepts arbitrary text', async () => {
    const setup = fixture(async () => result(['a']));
    const view = mount(TextEditor, {
      attachTo: document.body,
      global: setup.global,
      props: {
        field: choice('short_text'),
        objectKey: 'WorkItem',
        modelRevision: 'model-revision',
        input: '',
      },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    const input = view.get('input');
    (input.element as HTMLInputElement).focus();
    await input.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
      item.textContent?.includes('Первый'),
    );
    expect(option).toBeDefined();
    await new DOMWrapper(option!).trigger('click');
    await flushPromises();
    expect(view.emitted('change')?.at(-1)).toEqual(['Первый']);
    await view.setProps({ input: 'Первый' });
    await input.setValue('Произвольный текст вне справочника');
    expect(view.emitted('change')?.at(-1)).toEqual(['Произвольный текст вне справочника']);
    expect(setup.calls[0]?.purpose).toBe('suggest');
  });

  it('keeps free text array addition as a typed array rather than converting labels into enum keys', async () => {
    const setup = fixture(async () => result(['a']));
    const view = mount(ArrayEditor, {
      attachTo: document.body,
      global: setup.global,
      props: {
        field: choice('string_array'),
        objectKey: 'WorkItem',
        modelRevision: 'model-revision',
        input: '[]',
      },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    await view.get('input').setValue('Свободная строка');
    await view.get('button[aria-label="add"]').trigger('click');
    expect(view.emitted('change')?.at(-1)).toEqual(['["Свободная строка"]']);
    expect(setup.calls[0]?.purpose).toBe('suggest');
  });

  it('appends the same suggestion twice to a tag array and resets the selector', async () => {
    const setup = fixture(async () => result(['a']));
    const view = mount(ArrayEditor, {
      attachTo: document.body,
      global: setup.global,
      props: {
        field: choice('string_array'),
        objectKey: 'WorkItem',
        modelRevision: 'model-revision',
        input: '[]',
        segmented: true,
      },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    for (const expected of [['Первый'], ['Первый', 'Первый']]) {
      const items = await menu(view, 'choose');
      items.find((item) => item.textContent?.includes('Первый'))!.click();
      await flushPromises();
      expect(view.emitted('change')?.at(-1)).toEqual([JSON.stringify(expected)]);
      await view.setProps({ input: JSON.stringify(expected) });
      expect(view.get('button[aria-label="choose"]').text()).not.toContain('Первый');
    }
  });

  it('keeps the multiline editor while selecting a suggestion label', async () => {
    const setup = fixture(async () => result(['a']));
    const view = mount(LongTextEditor, {
      attachTo: document.body,
      global: setup.global,
      props: {
        field: choice('long_text'),
        objectKey: 'WorkItem',
        modelRevision: 'model-revision',
        input: 'Первая\nВторая',
      },
    });
    closers.push(() => view.unmount());
    await flushPromises();
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('Первая\nВторая');
    const items = await menu(view, 'Подсказки для choice');
    items.find((item) => item.textContent?.includes('Первый'))!.click();
    await flushPromises();
    expect(view.emitted('change')?.at(-1)).toEqual(['Первый']);
  });

  it('resolves transition modal choices from the merged command draft and persisted record version', async () => {
    const setup = fixture(async () => result(['b'], ['old']));
    const metadata = object([field('country'), choice()]);
    const row: RecordEnvelope = {
      objectKey: metadata.key,
      id: crypto.randomUUID(),
      version: 8,
      values: { country: 'A', choice: 'old' },
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    };
    const http: IHttpClient = {
      async request(path, decoder) {
        if (path === `/api/metadata/objects/${metadata.key}`) return decoder.parse(metadata);
        if (path === `/api/records/${metadata.key}/${row.id}?observe=false`)
          return decoder.parse(row);
        throw new Error(`Unexpected request ${path}`);
      },
    };
    const inputs = new PipelineInputs();
    const operation = inputs
      .execute(metadata.key, row.id, { country: 'B' }, async () => {
        throw new ApiError(422, 'PIPELINE_REQUIREMENTS', 'Введите поле', undefined, {
          fields: ['choice'],
        });
      })
      .catch(() => undefined);
    const view = mount(PipelineInputsDialog, {
      attachTo: document.body,
      global: {
        ...setup.global,
        provide: {
          ...setup.global.provide,
          [metadataPort as symbol]: new MetadataApi(http),
          [recordsPort as symbol]: new RecordsApi(http),
          [pipelineInputsPort as symbol]: inputs,
        },
      },
    });
    closers.push(() => {
      inputs.cancelAll();
      view.unmount();
    });
    await flushPromises();
    expect(setup.calls.at(-1)).toMatchObject({
      recordId: row.id,
      expectedVersion: 8,
      values: { country: 'B' },
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Прежний');
    inputs.cancelAll();
    await operation;
  });
});
