// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import LongTextEditor from '@core/fields/views/LongTextEditor.vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { field } from './fixtures';
vi.mock('@nuxt/ui/components/Textarea.vue', () => ({
  default: {
    name: 'TextareaPreviewProbe',
    props: ['autoresize'],
    template: '<textarea />',
  },
}));
it('measures expanded long text but not a fixed-height table preview', async () => {
  const fixedHeight = ref(true);
  const view = mount(LongTextEditor, {
    props: { field: field('description', 'long_text'), input: 'line\n'.repeat(50), quiet: true },
    global: {
      provide: { [collectionPreviewContext as symbol]: { fixedHeight } },
      stubs: { ClearValueButton: true },
    },
  });
  expect(view.getComponent({ name: 'TextareaPreviewProbe' }).props('autoresize')).toBe(false);
  fixedHeight.value = false;
  await flushPromises();
  expect(view.getComponent({ name: 'TextareaPreviewProbe' }).props('autoresize')).toBe(true);
  view.unmount();
});
