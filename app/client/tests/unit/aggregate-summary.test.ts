// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import AggregateSummary from '@core/presentation/AggregateSummary.vue';
import FieldValue from '@core/fields/FieldValue.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import type { AggregateOperation } from '@core/presentation/aggregate';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { field, object } from './fixtures';

const profile = { locale: ref('en-US'), timeZone: ref('UTC') };
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    ...profile,
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    enumLabel: (_object: string | undefined, _field: string, _key: string, label: string) => label,
  }),
}));
const views: VueWrapper[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.unmount();
  profile.locale.value = 'en-US';
  profile.timeZone.value = 'UTC';
});
function summary(
  descriptor: FieldDescriptor,
  operation: AggregateOperation,
  value: string | number | null,
) {
  const view = mount(AggregateSummary, {
    props: {
      metadata: object([descriptor]),
      aggregates: [{ field: descriptor.key, operation, value }],
      valueOnly: true,
    },
    global: { provide: { [fieldsPort as symbol]: createFieldRuntime() } },
  });
  views.push(view);
  return view;
}

it('renders an exact fractional duration average through the ordinary duration field renderer', () => {
  const view = summary(field('elapsed', 'duration'), 'avg', '90061.75');
  expect(view.text()).toBe('1d, 1h, 1m');
  expect(view.getComponent(FieldValue).props()).toMatchObject({
    field: { resultType: 'duration', computed: true },
    value: '90061.75',
  });
});

it('renders a huge count exactly without inheriting the counted source currency or precision', () => {
  const view = summary(
    field('amount', 'currency', { config: { currency: 'USD', precision: 3 } }),
    'count',
    '900719925474099312345',
  );
  expect(view.text()).toBe('900,719,925,474,099,312,345');
  expect(view.getComponent(FieldValue).props('field')).toMatchObject({
    type: 'integer',
    resultType: 'integer',
    config: {},
  });
  expect(view.text()).not.toContain('USD');
});

it('keeps decimal currency precision and its separate currency label without binary-number loss', () => {
  const view = summary(
    field('amount', 'currency', { config: { currency: 'EUR', precision: 3 } }),
    'sum',
    '-123456789012345678.98765',
  );
  expect(view.get('.field-currency').text()).toBe('-123,456,789,012,345,678.988 €');
  expect(view.getComponent(FieldValue).props('value')).toBe('-123456789012345678.98765');
});

it('uses the field date pattern and reacts to the profile display zone across a day boundary', async () => {
  const view = summary(
    field('firstSeen', 'datetime', { config: { displayFormat: 'yyyy/mm/dd HH:mm' } }),
    'min',
    '2026-01-01T01:05:00Z',
  );
  expect(view.text()).toBe('2026/01/01 01:05');
  profile.timeZone.value = 'America/Los_Angeles';
  await nextTick();
  expect(view.text()).toBe('2025/12/31 17:05');
  expect(view.getComponent(FieldValue).props('value')).toBe('2026-01-01T01:05:00Z');
});

it('uses the profile month language while a date-only minimum stays independent of the zone', async () => {
  profile.locale.value = 'ru';
  const view = summary(
    field('anniversary', 'date', { config: { displayFormat: 'dd mmmm yyyy' } }),
    'min',
    '2026-10-15',
  );
  expect(view.text()).toBe('15 октября 2026');
  profile.timeZone.value = 'Pacific/Honolulu';
  await nextTick();
  expect(view.text()).toBe('15 октября 2026');
});

it('renders an enum minimum using its known inactive option label and the shared pill', () => {
  const view = summary(
    field('state', 'enum', {
      config: {
        options: [
          { key: 'old_won', label: 'Closed successfully', color: '#112233', active: false },
        ],
      },
    }),
    'min',
    'old_won',
  );
  expect(view.text()).toBe('Closed successfully');
  expect(view.getComponent(OptionPill).props()).toMatchObject({
    label: 'Closed successfully',
    color: '#112233',
  });
});

it('keeps textual minima readable and escaped through the shared text field renderer', () => {
  const view = summary(field('title'), 'min', '<alpha> & beta');
  expect(view.text()).toBe('<alpha> & beta');
  expect(view.find('alpha').exists()).toBe(false);
  expect(view.getComponent(FieldValue).props('field').resultType).toBe('short_text');
});

it('renders derived aggregate values using their resultType and existing field configuration', () => {
  const view = summary(
    field('revenueRollup', 'rollup', {
      computed: true,
      resultType: 'currency',
      config: { currency: 'GBP', precision: 2 },
    }),
    'sum',
    '1234.5',
  );
  expect(view.get('.field-currency').text()).toBe('1,234.50 GBP');
  expect(view.getComponent(FieldValue).props('field')).toMatchObject({
    type: 'currency',
    resultType: 'currency',
    computed: true,
  });
});

it('keeps an integer average fractional while a null aggregate stays empty', () => {
  const average = summary(field('quantity', 'integer'), 'avg', '1.5');
  expect(average.text()).toBe('1.5');
  expect(average.getComponent(FieldValue).props('field').resultType).toBe('decimal');
  const empty = summary(field('quantity', 'integer'), 'sum', null);
  expect(empty.text()).toBe('');
  expect(empty.findComponent(FieldValue).exists()).toBe(false);
});
