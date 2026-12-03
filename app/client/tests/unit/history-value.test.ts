// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import HistoryValue from '@core/collaboration/HistoryValue.vue';
import { field } from './fixtures';

vi.mock('@core/fields/FieldValue.vue', () => ({
  default: { props: ['value'], template: '<span data-typed-value>{{ value }}</span>' },
}));
let view: VueWrapper | undefined;
afterEach(() => view?.unmount());

describe('historical field rendering', () => {
  it('uses the field renderer for the matching historical type', () => {
    view = mount(HistoryValue, {
      props: {
        objectKey: 'WorkItem',
        field: field('count', 'integer'),
        fieldType: 'integer',
        value: 42,
      },
    });
    expect(view.get('[data-typed-value]').text()).toBe('42');
  });
  it('safely shows the original value when the current field type differs', () => {
    const previous = '<img src=x onerror=alert(1)>';
    view = mount(HistoryValue, {
      props: {
        objectKey: 'WorkItem',
        field: field('details', 'rich_text'),
        fieldType: 'short_text',
        value: previous,
      },
    });
    expect(view.find('[data-typed-value]').exists()).toBe(false);
    expect(view.get('pre').text()).toBe(JSON.stringify(previous));
    expect(view.find('img').exists()).toBe(false);
  });
});
