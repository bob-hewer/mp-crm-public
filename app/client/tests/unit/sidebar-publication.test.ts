import { expect, it, vi } from 'vitest';
import { NavigationAuthoringAdapter } from '@platform/configuration/application/navigation-authoring-adapter';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import { bundle } from './fixtures';

it('keeps the navigation save guard available to locale overrides', async () => {
  const draft = new ConfigurationDraftState();
  draft.conflicts.value = [{ path: ['navigation'], local: null, remote: [] }];
  const adapter = new NavigationAuthoringAdapter({ export: vi.fn() }, draft);
  await expect(adapter.save([])).rejects.toMatchObject({ labelKey: 'configurationConflicts' });
});

it('stages navigation with other layout edits and rolls both back on global cancel', async () => {
  const draft = new ConfigurationDraftState();
  draft.replace('v1', bundle);
  draft.beginLayoutEditing();
  const pending = structuredClone(bundle);
  pending.entities[0]!.fields['pending'] = { type: 'short_text' };
  draft.change(pending);
  const api = { export: vi.fn(), plan: vi.fn(), publish: vi.fn() };
  const adapter = new NavigationAuthoringAdapter(api, draft);
  await adapter.save([]);
  expect(adapter.preview.value?.entries).toEqual([]);
  expect(draft.session.value?.snapshot.entities[0]?.fields['pending']).toEqual({
    type: 'short_text',
  });
  expect(draft.session.value?.dirty).toBe(true);
  expect(api.publish).not.toHaveBeenCalled();
  draft.finishLayoutEditing(true);
  expect(draft.session.value?.snapshot).toEqual(bundle);
  expect(adapter.preview.value).toBeUndefined();
});

it('offers ordinary CRM objects and excludes service-managed records in the menu picker', async () => {
  const source = structuredClone(bundle);
  source.entities.push({ ...source.entities[0]!, key: 'Booking', serviceManaged: true });
  const adapter = new NavigationAuthoringAdapter(
    { export: async () => ({ revision: 'v1', bundle: source }) },
    new ConfigurationDraftState(),
  );
  const menu = await adapter.load();
  expect(menu.entityKeys).not.toContain('Booking');
  expect(menu.entityKeys).toContain(source.entities[0]!.key);
});
