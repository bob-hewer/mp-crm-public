// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import RelationLinks from '@core/relations/views/RelationLinks.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';

vi.mock('@core/fields/views/ImageValue.vue', () => ({
  default: { template: '<span data-avatar />' },
}));

it('keeps every relation available to pack into preview lines and links only its title', async () => {
  const metadata = object([field('name'), field('recordImage', 'image')]);
  const items: RecordEnvelope[] = ['First', 'Second', 'Third'].map((name, index) => ({
    objectKey: 'WorkItem',
    id: String(index),
    version: 1,
    values: { name },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  }));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/records/:objectKey', name: 'records', component: { template: '<div />' } },
    ],
  });
  await router.push('/');
  const view = mount(RelationLinks, {
    props: { items, metadata: { WorkItem: metadata }, inline: true, lines: 1 },
    global: { plugins: [router] },
  });
  expect(view.findAll('[data-relation-link]')).toHaveLength(3);
  expect(view.findAll('a').map((link) => link.text())).toEqual(['First', 'Second', 'Third']);
  expect(view.findAll('a [data-avatar]')).toHaveLength(0);
  expect(view.findAll('[data-avatar]')).toHaveLength(3);
  expect(view.attributes('style')).toContain('max-height: 24px');
  await view.setProps({ lines: 4 });
  expect(view.attributes('style')).toContain('max-height: 96px');
  view.unmount();
});

it('uses published labels, routes and image support without full target metadata', async () => {
  const base: RecordEnvelope = {
    objectKey: 'Target',
    id: crypto.randomUUID(),
    version: 1,
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div/>' } },
      { path: '/records/:objectKey', name: 'records', component: { template: '<div/>' } },
      { path: '/users/:userId', name: 'user-detail', component: { template: '<div/>' } },
    ],
  });
  await router.push('/');
  const view = mount(RelationLinks, {
    props: {
      metadata: {},
      items: [
        {
          ...base,
          referenceLabel: 'Readable target',
          referenceReadable: true,
          referencePresentation: { open: 'record', hasImage: true },
        },
        {
          ...base,
          id: crypto.randomUUID(),
          referenceLabel: 'Restricted label',
          referenceReadable: false,
          referencePresentation: { open: null, hasImage: false },
        },
        {
          ...base,
          objectKey: 'User',
          id: crypto.randomUUID(),
          referenceLabel: 'Admin route',
          referenceReadable: true,
          referencePresentation: { open: 'user', hasImage: false },
        },
      ],
    },
    global: { plugins: [router] },
  });
  expect(view.findAll('a').map((node) => node.text())).toEqual(['Readable target', 'Admin route']);
  expect(view.text()).toContain('Restricted label');
  expect(view.findAll('[data-avatar]')).toHaveLength(2);
  view.unmount();
});

it('keeps plain linked and restricted values disabled with navigation on the allowed reference only', async () => {
  const allowed: RecordEnvelope = {
    objectKey: 'Target',
    id: 'target-1',
    version: 1,
    values: {},
    referenceLabel: 'Readable target',
    referenceReadable: true,
    referencePresentation: { open: 'record', hasImage: false },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/records/:objectKey', name: 'records', component: { template: '<div />' } },
    ],
  });
  await router.push('/');
  const view = mount(RelationLinks, {
    props: {
      metadata: {},
      control: true,
      items: [
        allowed,
        {
          ...allowed,
          id: 'target-2',
          referenceLabel: 'Restricted label',
          referenceReadable: false,
        },
      ],
    },
    global: { plugins: [router] },
  });
  const controls = view.findAll('input');
  expect(controls.map((input) => input.element.value)).toEqual([
    'Readable target',
    'Restricted label',
  ]);
  expect(controls.every((input) => input.element.disabled)).toBe(true);
  expect(view.findAll('a')).toHaveLength(1);
  expect(view.get('a').attributes('aria-label')).toBe('Readable target');
  expect(view.findAll('[data-collection-row]')).toHaveLength(2);
  view.unmount();
});
