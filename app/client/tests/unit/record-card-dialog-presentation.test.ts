// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';

const mobile = ref(false);
vi.mock('@core/layouts/use-mobile-layout', () => ({ useMobileLayout: () => mobile }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ entity: (key: string) => key }),
}));
let wrapper: VueWrapper | undefined;
afterEach(() => {
  wrapper?.unmount();
  mobile.value = false;
});

it('keeps the same unsaved editor while the opening policy changes between modal and drawer', async () => {
  const mounted = vi.fn();
  const Draft = defineComponent({
    setup() {
      mounted();
      return { draft: ref('') };
    },
    template: '<input v-model="draft" aria-label="Черновик" />',
  });
  wrapper = mount(RecordCardDialog, {
    attachTo: document.body,
    props: { objectKey: 'Contact' },
    slots: { default: Draft },
  });
  await flushPromises();
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Черновик"]')!;
  input.value = 'Не терять';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await wrapper.setProps({ modal: false });
  await flushPromises();
  expect(document.querySelector('input[aria-label="Черновик"]')).toBe(input);
  expect(input.value).toBe('Не терять');
  await wrapper.setProps({ modal: true });
  await flushPromises();
  expect(document.querySelector('input[aria-label="Черновик"]')).toBe(input);
  expect(mounted).toHaveBeenCalledOnce();
});
