// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { h } from 'vue';
import PageHeader from '@core/ui/PageHeader.vue';

describe('real Vue page header rendering', () => {
  it('renders action controls passed through the default slot', async () => {
    const clicked = vi.fn();
    const wrapper = mount(PageHeader, {
      props: { title: 'Records' },
      slots: {
        default: () => h('button', { onClick: clicked }, 'Create'),
      },
    });
    await wrapper.get('button').trigger('click');
    expect(clicked).toHaveBeenCalledOnce();
    expect(wrapper.get('h1').text()).toBe('Records');
    wrapper.unmount();
  });
  it('supports a named action slot without duplicating controls', () => {
    const wrapper = mount(PageHeader, {
      props: { title: 'Records' },
      slots: {
        actions: () => h('button', 'Save'),
        default: () => h('button', 'Fallback'),
      },
    });
    expect(wrapper.findAll('button')).toHaveLength(1);
    expect(wrapper.get('button').text()).toBe('Save');
    wrapper.unmount();
  });
  it('renders metadata labels as text, never executable markup', () => {
    const title = '<img src=x onerror=alert(1)>';
    const wrapper = mount(PageHeader, { props: { title } });
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.get('h1').text()).toBe(title);
    wrapper.unmount();
  });
});
