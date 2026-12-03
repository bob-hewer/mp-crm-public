// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { loadIconCatalogue, normalizeIconId, resolveIconComponent } from '@core/ui/icon-catalogue';

describe('icon module imports', () => {
  it('loads curated icons through the actual catalogue module', () => {
    expect(normalizeIconId('i-lucide-home')).toBe('home');
    expect(resolveIconComponent('home')).toBe(resolveIconComponent('house'));
    expect(resolveIconComponent('refresh')).toBe(resolveIconComponent('refresh-cw'));
    expect(resolveIconComponent('layout-grid')).toBe(resolveIconComponent('object'));
    expect(resolveIconComponent('object')).toBeTruthy();
  });
  it('loads the optional catalogue when explicitly requested', async () => {
    const catalogue = await loadIconCatalogue();
    expect(catalogue.some((entry) => entry.id === 'air-balloon')).toBe(true);
    expect(catalogue.length).toBeGreaterThan(1000);
    expect(resolveIconComponent('archive')).toBeTruthy();
  });
});

it('loads only the requested optional component and preserves unknown-icon fallback', async () => {
  const { mount, flushPromises } = await import('@vue/test-utils');
  const { h } = await import('vue');
  const balloon = mount({ render: () => h(resolveIconComponent('air-balloon')) });
  await flushPromises();
  await vi.dynamicImportSettled();
  expect(balloon.find('svg.tabler-icon-air-balloon').exists()).toBe(true);
  expect(resolveIconComponent('air-balloon')).toBe(resolveIconComponent('air-balloon'));
  balloon.unmount();
  const unknown = mount({ render: () => h(resolveIconComponent('this-icon-does-not-exist')) });
  await flushPromises();
  await vi.dynamicImportSettled();
  expect(unknown.find('svg.tabler-icon-layout-grid').exists()).toBe(true);
  unknown.unmount();
});
