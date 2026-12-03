// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import WidgetSurface from '@core/layouts/WidgetSurface.vue';

describe('card collection previews', () => {
  it('counts all records behind a paginated relation rather than only its loaded page', async () => {
    const wrapper = mount(WidgetSurface, {
      props: { widgetId: 'related-records', maxRows: 5 },
      slots: {
        default:
          '<div data-collection-preview data-collection-total="100"><div v-for="index in 50" :key="index" data-collection-row>Запись</div></div>',
      },
      global: { stubs: { UButton: { template: '<button><slot /></button>' }, AppIcon: true } },
    });
    await vi.waitFor(() => expect(wrapper.text()).toContain('Показать ещё 95'));
    wrapper.unmount();
  });
});
