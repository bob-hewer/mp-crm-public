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

it('preserves old picker IDs and locally renders outline and filled saved icons', async () => {
  const { mount } = await import('@vue/test-utils');
  const { default: AppIcon } = await import('@core/ui/AppIcon.vue');
  const catalogue = await loadIconCatalogue();
  expect(catalogue.map(({ id }) => id)).toContain('align-left2');
  expect(catalogue.map(({ id }) => id)).not.toContain('air-balloon-filled');
  const icon = mount(AppIcon, {
    props: { name: ' i-lucide-ab ', size: 17, stroke: 2.25, class: 'test-icon' },
  });
  await vi.waitFor(() => {
    const svg = icon.get('svg.tabler-icon-a-b');
    expect(svg.attributes('width')).toBe('17');
    expect(svg.attributes('height')).toBe('17');
    expect(svg.attributes('stroke-width')).toBe('2.25');
    expect(svg.attributes('aria-hidden')).toBe('true');
    expect(svg.classes()).toContain('test-icon');
    expect(svg.find('[stroke-width="2"]').exists()).toBe(false);
  });
  await icon.setProps({ name: 'i-tabler-air-balloon-filled' });
  await vi.waitFor(() => {
    expect(icon.find('svg.tabler-icon-air-balloon-filled [fill="currentColor"]').exists()).toBe(
      true,
    );
  });
  icon.unmount();
});

it('reads curated picker labels from the active locale after the catalogue is loaded', async () => {
  const { mount } = await import('@vue/test-utils');
  const { ref } = await import('vue');
  const { provideUiText } = await import('@core/i18n/ui-text');
  const catalogue = await loadIconCatalogue();
  const home = catalogue.find(({ id }) => id === 'home');
  const label = ref('Home');
  const provider = mount({
    setup() {
      provideUiText((key) => (key === 'home' ? label.value : key));
      return () => null;
    },
  });
  expect(home).toMatchObject({ label: 'Home', aliases: 'house обзор dashboard' });
  label.value = 'Главная';
  expect(home?.label).toBe('Главная');
  provider.unmount();
});

it('renders Markdown command glyphs synchronously with the command stroke and fallback', async () => {
  const { commandIcon } = await import('@core/fields/views/markdown-command-icon');
  const heading = commandIcon({ label: 'Heading', type: 'i-tabler-h-1' });
  const svg = heading.querySelector('svg.tabler-icon-h-1');
  expect(svg?.getAttribute('width')).toBe('16');
  expect(svg?.getAttribute('stroke-width')).toBe('1.6');
  expect(svg?.querySelector('path')?.getAttribute('d')).toMatch(/M19 18/);
  expect(heading.getAttribute('aria-hidden')).toBe('true');
  expect(commandIcon({ label: 'Unknown' }).querySelector('svg.tabler-icon-letter-t path')).not.toBe(
    null,
  );
});

it.each([
  ['align-justified', 'align-left-justified'],
  ['box-seam', 'package'],
  ['discount-check-filled', 'rosette-discount-check-filled'],
  ['message-circle-2', 'message-circle'],
  ['message-circle-2-filled', 'message-circle-filled'],
] as const)('renders %s with its existing %s glyph', async (id, glyph) => {
  const { mount } = await import('@vue/test-utils');
  const { default: AppIcon } = await import('@core/ui/AppIcon.vue');
  const { icons } = await import('@iconify-json/tabler');
  const expected = [...icons.icons[glyph]!.body.matchAll(/<path[^>]+\sd="([^"]+)"/g)].map(
    ([, path]) => path,
  );
  expect(expected.length).toBeGreaterThan(0);

  const icon = mount(AppIcon, { props: { name: 'i-tabler-' + id } });
  try {
    await vi.waitFor(() => expect(icon.find('svg').exists()).toBe(true));
    expect(icon.findAll('svg path').map((path) => path.attributes('d'))).toEqual(expected);
  } finally {
    icon.unmount();
  }
});
