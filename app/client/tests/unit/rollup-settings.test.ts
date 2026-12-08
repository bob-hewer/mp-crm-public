// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { computed, defineComponent, h, nextTick, ref } from 'vue';
import {
  readRollupFilter,
  writeRollupFilter,
} from '@platform/configuration/application/rollup-filter';
import RollupFilterEditor from '@platform/configuration/views/field-editor/RollupFilterEditor.vue';
import FieldGeneralSettings from '@platform/configuration/views/field-editor/FieldGeneralSettings.vue';
import FieldDialog from '@platform/configuration/views/FieldDialog.vue';
import { fieldEditorContext } from '@platform/configuration/application/field-editor-context';
import { bundle, field, fieldEditorEnvironment, object } from './fixtures';
import type { FieldSource } from '@platform/configuration/application/contracts';
import { ApiError } from '@core/http/errors';

vi.mock('@core/filters/FilterBuilder.vue', () => ({
  default: {
    name: 'FilterBuilder',
    props: ['metadata', 'modelValue'],
    template: '<div>Shared conditions</div>',
  },
}));

vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { name: 'UButton', template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: { name: 'USelect', template: '<select />' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: { name: 'UInput', template: '<input />' },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: { name: 'UCheckbox', props: ['label'], template: '<label>{{ label }}</label>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: { name: 'UModal', template: '<div><slot name="body" /><slot name="footer" /></div>' },
}));
vi.mock('@platform/configuration/application/field-editor-composition', async () => {
  const { default: FieldCalculationSettings } =
    await import('@platform/configuration/views/field-editor/FieldCalculationSettings.vue');
  return {
    fieldEditorComposition: (type: string) => (type === 'rollup' ? [FieldCalculationSettings] : []),
  };
});
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));
const Button = defineComponent({
  setup(_, { slots, attrs }) {
    return () => h('button', attrs, slots.default?.());
  },
});
const Checkbox = defineComponent({
  props: ['label', 'modelValue'],
  setup(props) {
    return () => h('label', props.label);
  },
});
const Modal = defineComponent({
  setup(_, { slots }) {
    return () => h('div', [slots.body?.(), slots.footer?.()]);
  },
});
const stubs = { UButton: Button, UCheckbox: Checkbox, UModal: Modal, USelect: true, UInput: true };
it.each(['sum', 'avg'])('offers related numeric expressions as paths for %s', async (aggregate) => {
  const workItem = {
    ...bundle.entities[0]!,
    fields: {
      entries: { type: 'relation_many' },
      total: { type: 'rollup', config: { calculation: { path: 'entries.amount', aggregate } } },
    },
    relations: {
      entries: { kind: 'one_to_many' as const, sourceField: 'entries', target: 'Entry' },
    },
  };
  const entry = {
    ...bundle.entities[0]!,
    key: 'Entry',
    fields: {
      amount: { type: 'expression', config: { source: '1 / 2' } },
      description: { type: 'expression', config: { source: '"text"' } },
    },
  };
  const fields = [
    field('amount', 'expression', { resultType: 'decimal', config: { precision: 12 } }),
    field('description', 'expression', { resultType: 'short_text' }),
  ];
  const view = mount(FieldDialog, {
    props: {
      open: true,
      entity: workItem,
      bundle: { ...bundle, entities: [workItem, entry] },
      fieldKey: 'total',
      fieldLabel: 'Total',
      types: [],
      persist: vi.fn(),
    },
    global: {
      ...fieldEditorEnvironment(async (key) => ({ ...object(key === 'Entry' ? fields : []), key })),
      stubs: {
        ...stubs,
        FieldRuleSettings: true,
        FieldRebuildButton: true,
        USelectMenu: {
          name: 'CalculationPaths',
          props: ['items'],
          template: '<div />',
        },
      },
    },
  });
  await flushPromises();
  const [relation, value] = view.findAllComponents({ name: 'CalculationPaths' });
  expect(relation!.props('items')).toEqual([{ value: 'entries', label: 'entries' }]);
  expect(value!.props('items')).toEqual([{ value: 'entries.amount', label: 'amount' }]);
  expect(view.text()).toContain('fieldType_decimal');
  view.unmount();
});

describe('rollup condition blocks', () => {
  it('adapts historical OR and exact decimals to the shared builder contract', () => {
    const wrapper = mount(RollupFilterEditor, {
      props: {
        modelValue: 'startsWith(name, "Pay") || amount >= 1.00000000000000000001',
        fields: [
          { value: 'name', label: 'Название', type: 'short_text' },
          { value: 'amount', label: 'Сумма', type: 'decimal' },
        ],
      },
      global: { stubs },
    });
    const builder = wrapper.getComponent({ name: 'FilterBuilder' });
    expect(builder.props('modelValue')).toEqual([
      {
        logic: 'or',
        filters: [
          { field: 'name', op: 'starts_with', value: 'Pay' },
          { field: 'amount', op: 'gte', value: '1.00000000000000000001' },
        ],
      },
    ]);
    expect(builder.props('metadata').labels).toEqual({ name: 'Название', amount: 'Сумма' });
  });
  it('allows an empty filter without formula validation', () => {
    expect(writeRollupFilter(readRollupFilter(''))).toBe('');
  });
  it('round-trips nested AND/OR, booleans, null and exact decimals', () => {
    const source =
      '(status == "paid" || (active == false && amount >= -123456789012345.6789)) && owner.name != null';
    const tree = readRollupFilter(source);
    expect(readRollupFilter(writeRollupFilter(tree))).toEqual(tree);
    expect(writeRollupFilter(tree)).toContain('-123456789012345.6789');
  });
  it('escapes string values and retains string functions', () => {
    const tree = readRollupFilter('contains(name, "a\\\"b") || !contains(name, "x")');
    expect(readRollupFilter(writeRollupFilter(tree))).toEqual(tree);
  });
  it('rejects unsupported expressions rather than silently changing their meaning', () => {
    expect(() => readRollupFilter('amount + tax > 3')).toThrow();
    expect(() => readRollupFilter('active == otherFlag')).toThrow();
  });
  it('renders blocks instead of an expression input and preserves unsupported saved filters', async () => {
    const notify = notificationError.mock.calls.length;
    const wrapper = mount(RollupFilterEditor, {
      props: { modelValue: 'amount + tax > 3', fields: [] },
      global: { stubs },
    });
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(notificationError).toHaveBeenCalledTimes(notify);
    expect(wrapper.text()).toContain('Сохранённое выражение требует перевода');
    expect(wrapper.props('modelValue')).toBe('amount + tax > 3');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    await wrapper.get('button').trigger('click');
    expect(wrapper.emitted('update:modelValue')).toEqual([[[]]]);
    await wrapper.setProps({ modelValue: [] });
    expect(wrapper.text()).toContain('Shared conditions');
  });
});

describe('computed field presentation', () => {
  it.each<FieldSource>([
    { type: 'rollup' },
    { type: 'lookup' },
    { type: 'decimal', formula: { enabled: true, expression: '1' } },
  ])(
    'hides quick edit for $type and restores the control after disabling a formula',
    async (source) => {
      const field = ref(source);
      const computedField = computed(
        () =>
          ['lookup', 'rollup'].includes(field.value.type) || field.value.formula?.enabled === true,
      );
      const model = {
        field,
        computedField,
        unique: ref(false),
        uniqueAvailable: computed(() => !computedField.value),
        label: ref(''),
        key: ref(''),
        inputErrors: ref({}),
        fieldKey: ref(undefined),
        types: [],
        formulaAllowed: computed(() => field.value.type === 'decimal'),
        presentation: computed(() => ({ inlineEditable: true })),
        t: (key: string) => key,
        canEdit: () => true,
      };
      const wrapper = mount(FieldGeneralSettings, {
        global: { stubs, provide: { [fieldEditorContext as symbol]: model } },
      });
      expect(wrapper.text()).not.toContain('inlineEditable');
      if (field.value.formula) {
        field.value.formula.enabled = false;
        await nextTick();
        expect(wrapper.text()).toContain('inlineEditable');
      }
    },
  );
  it.each<FieldSource>([
    { type: 'rollup', config: { calculation: { path: 'items.amount', aggregate: 'sum' } } },
    { type: 'lookup', config: { calculation: { path: 'owner.name' } } },
    { type: 'decimal', formula: { enabled: true, expression: '1' } },
  ])('saves quick edit as false for $type even with a stale true setting', async (source) => {
    const persist = vi.fn<(key: string, field: FieldSource, label: string) => Promise<void>>();
    const entity = {
      ...bundle.entities[0]!,
      fields: { total: { ...source, presentation: { inlineEditable: true, copyable: true } } },
    };
    const wrapper = mount(FieldDialog, {
      props: {
        open: true,
        entity,
        bundle: { ...bundle, entities: [entity] },
        fieldKey: 'total',
        fieldLabel: 'Total',
        types: [],
        persist,
      },
      global: {
        ...fieldEditorEnvironment(),
        stubs: {
          ...stubs,
          FieldGeneralSettings: true,
          FieldCalculationSettings: true,
          FieldFormulaSettings: true,
          FieldStorageSettings: true,
          FieldDefaultSettings: true,
          FieldRebuildButton: true,
        },
      },
    });
    await nextTick();
    const save = wrapper.findAll('button').find((button) => button.text() === 'save')!;
    await save.trigger('click');
    const saved = persist.mock.calls[0]![1];
    expect(saved.presentation).toEqual({ inlineEditable: false, copyable: true });
  });
});

describe('field settings submission', () => {
  function dialog(
    field: FieldSource,
    persist: (key: string, field: FieldSource, label: string) => Promise<void>,
  ) {
    const entity = { ...bundle.entities[0]!, fields: { total: field } };
    const view = mount(FieldDialog, {
      props: {
        open: true,
        entity,
        bundle,
        fieldKey: 'total',
        fieldLabel: 'Total',
        types: [],
        persist,
      },
      global: {
        ...fieldEditorEnvironment(),
        stubs: { ...stubs, FieldRebuildButton: true },
      },
    });
    const button = (name: string) => view.findAll('button').find((item) => item.text() === name)!;
    return { view, button };
  }

  it('keeps an incomplete formula open and cancels without persistence', async () => {
    const persist = vi.fn();
    const { view, button } = dialog(
      { type: 'decimal', formula: { enabled: true, expression: '(' } },
      persist,
    );
    await button('save').trigger('click');
    expect(persist).not.toHaveBeenCalled();
    expect(view.emitted('update:open')).toBeUndefined();
    await button('cancel').trigger('click');
    expect(persist).not.toHaveBeenCalled();
    expect(view.emitted('update:open')).toEqual([[false]]);
    view.unmount();
  });

  it('awaits persistence, keeps protected metadata failures inline, and closes after retry', async () => {
    const notify = notificationError.mock.calls.length;
    let fail!: (reason: unknown) => void;
    const persist = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const { view, button } = dialog({ type: 'short_text' }, persist);
    await button('save').trigger('click');
    expect(persist).toHaveBeenCalledOnce();
    expect(view.emitted('update:open')).toBeUndefined();
    expect(button('cancel').attributes('disabled')).toBeDefined();
    fail(
      new ApiError(
        422,
        'CONFIGURATION_INVALID',
        'Service object settings are managed by the application',
      ),
    );
    await flushPromises();
    expect(view.get('[role="alert"]').text()).toContain(
      'Измените его в настройках соответствующего модуля',
    );
    expect(view.emitted('update:open')).toBeUndefined();
    expect(notificationError).toHaveBeenCalledTimes(notify);
    await button('save').trigger('click');
    await flushPromises();
    expect(view.emitted('update:open')).toEqual([[false]]);
    view.unmount();
  });
});
