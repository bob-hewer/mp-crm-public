// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import InlineFieldSession from '@core/records/views/InlineFieldSession.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import DurationEditor from '@core/fields/views/DurationEditor.vue';
import TextEditor from '@core/fields/views/TextEditor.vue';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { fieldsPort } from '@core/runtime/ports';
import { field, runtime } from './fixtures';
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const cleanup: VueWrapper[] = [];
afterEach(() => cleanup.splice(0).forEach((view) => view.unmount()));
function editor(type = 'short_text', value: unknown = 'Before') {
  const descriptor = field('value', type);
  const view = mount(InlineFieldEditor, {
    attachTo: document.body,
    props: { field: descriptor, value, objectKey: 'Test', modelRevision: 'm1', quiet: true },
    global: {
      plugins: [createRouter({ history: createMemoryHistory(), routes: [] })],
      stubs: { UIcon: true },
      provide: {
        [fieldsPort as symbol]: {
          resolve: () => ({
            ...runtime.resolve(descriptor),
            ...(type === 'datetime' || type === 'date'
              ? { handler: new TemporalHandler(type) }
              : {}),
            edit:
              type === 'datetime' || type === 'date'
                ? DateEditor
                : type === 'duration'
                  ? DurationEditor
                  : TextEditor,
          }),
        },
      },
    },
  });
  cleanup.push(view);
  return view;
}
it('keeps the native text input and selection while creating just the focused session, then releases it', async () => {
  const first = editor();
  const second = editor();
  const input = first.get('input').element as HTMLInputElement;
  expect(first.findComponent(InlineFieldSession).exists()).toBe(false);
  input.focus();
  input.setSelectionRange(2, 4);
  await flushPromises();
  expect(first.get('input').element).toBe(input);
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
  expect(first.findComponent(InlineFieldSession).exists()).toBe(true);
  expect(second.findComponent(InlineFieldSession).exists()).toBe(false);
  await first.get('input').setValue('First input');
  await first.get('input').trigger('keydown', { key: 'Enter' });
  const save = first.emitted('save')!.at(-1)!;
  expect(save[0]).toEqual({ value: 'First input' });
  await first.setProps({ value: 'First input' });
  (save[1] as () => void)();
  await flushPromises();
  expect(first.findComponent(InlineFieldSession).exists()).toBe(false);
  expect(first.get('input').element).toBe(input);
  expect(input.value).toBe('First input');
});
it('retains a failed save and releases cancellation without losing the remote value', async () => {
  const view = editor();
  (view.get('input').element as HTMLInputElement).focus();
  await flushPromises();
  await view.get('input').setValue('Draft');
  await view.get('input').trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
  await view.setProps({ value: 'Remote' });
  expect((view.get('input').element as HTMLInputElement).value).toBe('Draft');
  const generation = view.findComponent(TextEditor).props('resetKey');
  await view.get('input').trigger('keydown', { key: 'Escape' });
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(false);
  expect(view.findComponent(TextEditor).props('resetKey')).toBeGreaterThan(generation ?? 0);
  expect((view.get('input').element as HTMLInputElement).value).toBe('Remote');
});
it('gives the native all-day duration input a localized full unit label', () => {
  const view = mount(DurationEditor, {
    global: { stubs: { UIcon: true } },
    props: {
      field: field('duration', 'duration'),
      input: '86400',
      allDay: true,
      label: 'Длительность',
    },
  });
  cleanup.push(view);
  expect(view.get('input').attributes('aria-label')).toBe('Длительность в днях');
});

it.each(['datetime', 'duration'])(
  'activates the selected %s segment without changing its value',
  async (type) => {
    const view = editor(type, type === 'datetime' ? '2026-10-09T10:35:00Z' : 38100);
    expect(view.find('[data-reka-date-field-segment]').exists()).toBe(false);
    const minute = view.get('[data-segment="minute"]').element as HTMLElement;
    minute.focus();
    await flushPromises();
    expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
    expect(document.activeElement?.getAttribute('data-segment')).toBe('minute');
    expect(view.emitted('save')).toBeUndefined();
  },
);
it('opens the date picker on the first pointer press', async () => {
  const view = editor('datetime', '2026-10-09T10:35:00Z');
  await view.get('button[aria-label="calendar"]').trigger('pointerdown', { button: 0 });
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
  expect(view.get('button[aria-label="calendar"]').attributes('aria-expanded')).toBe('true');
});
it('does not announce a fabricated date for an empty dormant field', () => {
  const view = editor('datetime', null);
  const values = view.findAll('[role="spinbutton"]');
  expect(values.length).toBeGreaterThan(0);
  expect(values.every((segment) => segment.text() === '')).toBe(true);
});
it('closes a date-only picker when choosing its current date without clearing it', async () => {
  const view = editor('date', '2026-10-09');
  await view.get('button[aria-label="calendar"]').trigger('pointerdown', { button: 0 });
  await flushPromises();
  document.querySelector<HTMLElement>('[data-value="2026-10-09"]')!.click();
  await flushPromises();
  expect(view.get('button[aria-label="calendar"]').attributes('aria-expanded')).toBe('false');
  expect(view.emitted('save')).toBeUndefined();
  expect(view.get('[data-segment="day"]').text()).toBe('09');
});
it.each(['date', 'allDay'])(
  'closes and commits a %s picker immediately after choosing a day',
  async (kind) => {
    const view = editor(
      kind === 'date' ? 'date' : 'datetime',
      kind === 'date' ? '2026-10-09' : '2026-10-09T00:00:00Z',
    );
    if (kind === 'allDay') await view.setProps({ allDay: true });
    await view.get('button[aria-label="calendar"]').trigger('pointerdown', { button: 0 });
    await flushPromises();
    const day = document.querySelector<HTMLElement>('[data-value^="2026-10-10"]');
    expect(day).not.toBeNull();
    day!.click();
    await flushPromises();
    expect(view.get('button[aria-label="calendar"]').attributes('aria-expanded')).toBe('false');
    expect(view.emitted('save')).toHaveLength(1);
    expect(view.emitted('save')![0]![0]).toEqual({
      value: kind === 'date' ? '2026-10-10' : '2026-10-10T00:00:00Z',
    });
  },
);
it.each(['apply', 'Enter'])('commits the chosen datetime once using %s', async (action) => {
  const view = editor('datetime', '2026-10-09T10:35:00Z');
  await view.get('button[aria-label="calendar"]').trigger('pointerdown', { button: 0 });
  await flushPromises();
  const day = document.querySelector<HTMLElement>('[data-value^="2026-10-10"]');
  expect(day).not.toBeNull();
  if (action === 'Enter') {
    day!.focus();
    day!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
    );
  } else {
    day!.click();
    await flushPromises();
    expect(view.emitted('save')).toBeUndefined();
    expect(view.get('button[aria-label="calendar"]').attributes('aria-expanded')).toBe('true');
    const apply = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'apply',
    );
    expect(apply).toBeDefined();
    apply!.click();
  }
  await flushPromises();
  expect(view.get('button[aria-label="calendar"]').attributes('aria-expanded')).toBe('false');
  expect(view.emitted('save')).toHaveLength(1);
  expect(view.emitted('save')![0]![0]).toEqual({ value: '2026-10-10T10:35:00Z' });
});
it.each(['datetime', 'duration'])(
  'uses identical theme classes and displayed segments for dormant %s',
  async (type) => {
    const component = type === 'datetime' ? DateEditor : DurationEditor;
    const view = mount(component, {
      global: { stubs: { UIcon: true } },
      props: {
        field: field('value', type),
        input: type === 'datetime' ? '2026-10-09T10:35:00' : '38100',
        quiet: true,
      },
    });
    cleanup.push(view);
    const appearance = () =>
      view.findAll('[data-slot="base"],[data-slot="segment"]').map((element) => ({
        slot: element.attributes('data-slot'),
        part: element.attributes('data-segment'),
        classes: element.attributes('class'),
        text: element.attributes('data-slot') === 'segment' ? element.text() : '',
      }));
    const before = appearance();
    await view.setProps({ dormant: true });
    expect(appearance()).toEqual(before);
  },
);
