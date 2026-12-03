// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { defineComponent, h, nextTick, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient } from '@tanstack/vue-query';
import FieldEditingNotice from '@core/fields/FieldEditingNotice.vue';
import { useFieldEditing } from '@core/fields/use-field-editing';
import {
  FieldEditing,
  fieldEditingPort,
  occupiedMessage,
  type FieldSnapshot,
} from '@core/fields/field-editing';
import { FieldHighlights } from '@core/fields/field-highlight';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { field, runtime } from './fixtures';
import { fieldsPort } from '@core/runtime/ports';

beforeEach(() => setActivePinia(createPinia()));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));

const address = {
  objectKey: 'WorkItem',
  recordId: '10000000-0000-4000-8000-000000000001',
  fieldKey: 'name',
};
const actorId = '20000000-0000-4000-8000-000000000001';
let view: VueWrapper;
let service: FieldEditing;
let cache: QueryClient;
afterEach(() => {
  view?.unmount();
  service?.clear();
  cache?.clear();
  vi.useRealTimers();
});
function setup(descriptor?: FieldDescriptor) {
  vi.useFakeTimers();
  cache = new QueryClient();
  service = new FieldEditing(cache, new FieldHighlights());
  const sent: { type: string; requestId: string; token?: string }[] = [];
  service.attach((frame) => {
    sent.push(JSON.parse(frame));
    return true;
  });
  service.connected();
  const current = ref(address);
  const revoke = vi.fn();
  let driver!: ReturnType<typeof useFieldEditing>;
  view = mount(
    defineComponent({
      setup() {
        driver = useFieldEditing(() => current.value, revoke);
        return () =>
          h(FieldEditingNotice, {
            participant: driver.participant.value,
            state: driver.state.value,
            message: driver.message.value,
            field: descriptor,
          });
      },
    }),
    {
      global: {
        provide: { [fieldEditingPort as symbol]: service, [fieldsPort as symbol]: runtime },
        stubs: {
          UPopover: {
            props: ['open'],
            template:
              '<div :data-open="open"><slot /><div v-if="open"><slot name="content" /></div></div>',
          },
          UButton: {
            props: ['loading'],
            emits: ['click'],
            template:
              '<button :data-loading="loading" @click="$emit(\'click\', $event)"><slot /></button>',
          },
        },
      },
    },
  );
  function receive(field: FieldSnapshot) {
    service.receive({ type: 'fields.changed', fields: [field] });
  }
  async function begin() {
    driver.begin();
    const request = [...sent].reverse().find((frame) => frame.type === 'field.begin')!;
    service.receive({ type: 'field.ack', requestId: request.requestId });
    await driver.participant.value!.ready;
    await nextTick();
    return driver.participant.value!;
  }
  return { current, driver, revoke, sent, receive, begin };
}
function snapshot(generation = 1, value: unknown = 'Before'): FieldSnapshot {
  return {
    ...address,
    generation,
    exclusive: null,
    revoked: [],
    value,
    editors: [],
    record: {
      objectKey: address.objectKey,
      id: address.recordId,
      version: generation,
      values: { name: value },
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    },
  };
}
it('does not report its own presence after editing ends before the server acknowledges it', async () => {
  const test = setup();
  const participant = await test.begin();
  test.receive({
    ...snapshot(),
    editors: [{ token: participant.token, actorId, label: 'Me', ordinal: 1 }],
  });
  await nextTick();
  expect(useNotificationHistory().entries).toHaveLength(0);
  test.driver.end();
  await nextTick();
  expect(useNotificationHistory().entries).toHaveLength(0);
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
  test.receive(snapshot(2));
  await nextTick();
  expect(useNotificationHistory().entries).toHaveLength(0);
});
it('waits for its current participation before comparing editors after a rapid re-entry', async () => {
  const test = setup();
  const first = await test.begin();
  test.receive({
    ...snapshot(),
    editors: [{ token: first.token, actorId, label: 'Me', ordinal: 1 }],
  });
  test.driver.end();
  const current = await test.begin();
  expect(current.token).not.toBe(first.token);
  expect(useNotificationHistory().entries).toHaveLength(0);
  test.receive({
    ...snapshot(2),
    editors: [{ token: current.token, actorId, label: 'Me', ordinal: 2 }],
  });
  await nextTick();
  expect(useNotificationHistory().entries).toHaveLength(0);
  test.receive({
    ...snapshot(3),
    editors: [
      { token: current.token, actorId, label: 'Me', ordinal: 2 },
      { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 3 },
    ],
  });
  await nextTick();
  expect(useNotificationHistory().entries.at(0)?.description).toBe(
    'Это поле редактирует Other editor.',
  );
});
it('shows ejection while the other editor holds the field, then clears it when the field is free', async () => {
  const test = setup();
  expect(view.find('[data-open]').exists()).toBe(false);
  expect(view.find('.field-editing-anchor').exists()).toBe(true);
  const participant = await test.begin();
  const owner = { token: crypto.randomUUID(), actorId, label: 'First editor', ordinal: 1 };
  test.receive({
    ...snapshot(2),
    exclusive: owner.token,
    editors: [owner],
    revoked: [participant.token],
  });
  await nextTick();
  expect(test.revoke).toHaveBeenCalledOnce();
  expect(test.driver.participant.value).toBeUndefined();
  expect(useNotificationHistory().entries.at(0)?.description).toBe(occupiedMessage);
  expect(view.text()).not.toContain(occupiedMessage);
  service.receive({
    type: 'fields.changed',
    fields: [
      { ...address, generation: 3, exclusive: null, revoked: [participant.token], editors: [] },
    ],
  });
  await nextTick();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
  expect(view.find('[data-open]').exists()).toBe(false);
  expect(useNotificationHistory().entries.at(0)?.description).toBe(occupiedMessage);
  expect(test.driver.message.value).toBe('');
});
it('uses initial presence without inventing a record or rendering an uncommitted value', async () => {
  const test = setup(field('name'));
  const participant = await test.begin();
  service.receive({
    type: 'fields.changed',
    fields: [
      {
        ...address,
        generation: 1,
        exclusive: null,
        revoked: [],
        value: 'Presence is not a committed value',
        editors: [
          { token: participant.token, actorId, label: 'Me', ordinal: 1 },
          { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 },
        ],
      },
    ],
  });
  await nextTick();
  expect(test.driver.state.value?.record).toBeUndefined();
  expect(test.driver.participant.value?.remote).toBeUndefined();
  expect(useNotificationHistory().entries.at(0)?.description).toBe(
    'Это поле редактирует Other editor.',
  );
  expect(view.text()).not.toContain('Новое значение');
  expect(
    cache.getQueryData(['records', address.objectKey, 'one', address.recordId]),
  ).toBeUndefined();
});
it('does not carry an occupied message to a different field address', async () => {
  const test = setup();
  const participant = await test.begin();
  test.receive({
    ...snapshot(2),
    exclusive: actorId,
    editors: [{ token: actorId, actorId, label: 'First editor', ordinal: 1 }],
    revoked: [participant.token],
  });
  await nextTick();
  expect(useNotificationHistory().entries.at(0)?.description).toBe(occupiedMessage);
  expect(view.text()).not.toContain(occupiedMessage);
  test.current.value = { ...address, fieldKey: 'other' };
  await nextTick();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
});
it('closes a remote-change notice when editing ends after saving or cancelling', async () => {
  const test = setup();
  await test.begin();
  const other = { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 };
  test.receive({ ...snapshot(), editors: [other] });
  test.receive(snapshot(2, 'Remote'));
  await nextTick();
  expect(useNotificationHistory().entries.at(0)?.description).toBe('Поле изменено: Other editor.');
  test.driver.end();
  await nextTick();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
});
it('summarizes a large incoming relation while accepting its complete membership', async () => {
  const test = setup(field('name', 'relation_many'));
  await test.begin();
  test.receive({
    ...snapshot(1, []),
    editors: [{ token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 }],
  });
  const members = Array.from({ length: 1001 }, () => crypto.randomUUID());
  test.receive(snapshot(2, members));
  await nextTick();
  expect(view.get('[data-field-editing-notice]').text()).toContain('Связей: 1001');
  expect(view.html()).not.toContain(members[0]);
  expect(view.findAll('input')).toHaveLength(0);
  const accept = view.findAll('button').find((button) => button.text() === 'Принять изменение')!;
  await accept.trigger('click');
  expect(view.findComponent(FieldEditingNotice).emitted('accept')).toEqual([[members]]);
});
it('clears a failed priority request when its editing participation ends', async () => {
  const test = setup();
  const participant = await test.begin();
  test.receive({
    ...snapshot(),
    editors: [
      { token: participant.token, actorId, label: 'Me', ordinal: 1 },
      { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 },
    ],
  });
  await nextTick();
  await view.get('button').trigger('click');
  await flushPromises();
  const priority = [...test.sent].reverse().find((frame) => frame.type === 'field.priority')!;
  service.receive({
    type: 'field.ack',
    requestId: priority.requestId,
    error: 'Не удалось применить',
  });
  await flushPromises();
  expect(
    useNotificationHistory().entries.some(
      (entry) =>
        entry.description === 'Повторите попытку или передайте диагностику администратору.',
    ),
  ).toBe(true);
  expect(view.text()).not.toContain('Не удалось применить');
  test.driver.end();
  await nextTick();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
  await test.begin();
  expect(view.text()).not.toContain('Не удалось применить');
});
it('ignores a delayed priority failure from an already ended participation', async () => {
  const test = setup();
  const participant = await test.begin();
  test.receive({
    ...snapshot(),
    editors: [
      { token: participant.token, actorId, label: 'Me', ordinal: 1 },
      { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 },
    ],
  });
  await nextTick();
  await view.get('button').trigger('click');
  await flushPromises();
  const priority = [...test.sent].reverse().find((frame) => frame.type === 'field.priority')!;
  test.driver.end();
  await nextTick();
  service.receive({
    type: 'field.ack',
    requestId: priority.requestId,
    error: 'Не удалось применить',
  });
  await flushPromises();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
});
it('does not reopen a priority error after the other editor has already left', async () => {
  const test = setup();
  const participant = await test.begin();
  const me = { token: participant.token, actorId, label: 'Me', ordinal: 1 };
  test.receive({
    ...snapshot(),
    editors: [me, { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 }],
  });
  await nextTick();
  await view.get('button').trigger('click');
  await flushPromises();
  const priority = [...test.sent].reverse().find((frame) => frame.type === 'field.priority')!;
  test.receive({ ...snapshot(2), editors: [me] });
  await nextTick();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
  service.receive({
    type: 'field.ack',
    requestId: priority.requestId,
    error: 'Не удалось применить',
  });
  await flushPromises();
  expect(view.find('[data-field-editing-notice]').exists()).toBe(false);
});
