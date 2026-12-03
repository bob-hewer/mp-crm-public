// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ entity: (key: string) => key }),
}));

let wrapper: VueWrapper | undefined;
afterEach(() => wrapper?.unmount());

it('exposes the entity name on the real modal containing the shared record card', async () => {
  wrapper = mount(RecordCardDialog, {
    attachTo: document.body,
    props: { objectKey: 'IconProbe' },
    slots: { default: '<div class="record-workspace">Calendar record</div>' },
  });
  await flushPromises();
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  const label = dialog?.getAttribute('aria-labelledby');
  expect(label).toBeTruthy();
  expect(document.getElementById(label!)?.textContent?.trim()).toBe('IconProbe');
  expect(dialog?.querySelector('.record-card-dialog .record-workspace')?.textContent).toBe(
    'Calendar record',
  );
});
