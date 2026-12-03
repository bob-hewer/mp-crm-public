// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { provideBreadcrumbs } from '@core/shell/breadcrumb-context';
import { useCurrentBreadcrumbs, usePageBreadcrumbs } from '@core/shell/breadcrumbs';

describe('application breadcrumb ownership', () => {
  it('uses the full record title and restores the list path on collapse or unmount', async () => {
    const full = ref(false);
    const open = ref(true);
    const title = ref('First');
    const Record = defineComponent({
      setup() {
        usePageBreadcrumbs(
          () => (full.value ? [{ label: 'Records', to: '/records' }, { label: title.value }] : []),
          10,
        );
        return () => null;
      },
    });
    const List = defineComponent({
      setup() {
        usePageBreadcrumbs(() => [{ label: 'Records' }]);
        return () => (open.value ? h(Record) : null);
      },
    });
    const Crumbs = defineComponent({
      setup() {
        const items = useCurrentBreadcrumbs();
        return () => h('nav', items.value.map((item) => item.label).join(' / '));
      },
    });
    const Shell = defineComponent({
      setup() {
        provideBreadcrumbs();
        return () => [h(Crumbs), h(List)];
      },
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/records', component: List }],
    });
    await router.push('/records');
    const wrapper = mount(Shell, { global: { plugins: [router] } });
    await nextTick();
    expect(wrapper.get('nav').text()).toBe('Records');
    full.value = true;
    await nextTick();
    expect(wrapper.get('nav').text()).toBe('Records / First');
    title.value = 'Renamed';
    await nextTick();
    expect(wrapper.get('nav').text()).toBe('Records / Renamed');
    full.value = false;
    await nextTick();
    expect(wrapper.get('nav').text()).toBe('Records');
    full.value = true;
    open.value = false;
    await nextTick();
    expect(wrapper.get('nav').text()).toBe('Records');
    wrapper.unmount();
  });
});
