import { LocalizedError } from '@core/i18n/localized-error';
import { computed } from 'vue';
import type { ConfigurationBundle } from './contracts';
import type {
  NavigationAuthoringEntry,
  NavigationAuthoringPort,
  NavigationAuthoringSource,
} from '@core/shell/navigation-authoring';
import { cloneJson } from '@core/value/clone-json';
import type { ConfigurationApi } from './configuration-api';
import type { ConfigurationDraftState } from './configuration-draft-state';

export class NavigationAuthoringAdapter implements NavigationAuthoringPort {
  constructor(
    private readonly api: Pick<ConfigurationApi, 'export'>,
    private readonly draft: ConfigurationDraftState,
  ) {}

  readonly preview = computed(() => {
    const bundle = this.draft.session.value?.snapshot;
    return this.draft.layoutEditing.value && bundle ? this.source(bundle) : undefined;
  });

  async load(signal?: AbortSignal): Promise<NavigationAuthoringSource> {
    if (this.preview.value) return this.preview.value;
    const generation = this.draft.generation;
    const exported = await this.api.export(signal);
    this.assertCurrent(generation);
    this.draft.synchronize(exported.revision, exported.bundle);
    const bundle = this.draft.session.value?.bundle ?? exported.bundle;
    return this.source(bundle);
  }
  private source(bundle: ConfigurationBundle): NavigationAuthoringSource {
    return {
      entries: bundle.navigation ? cloneJson(bundle.navigation) : null,
      entityKeys: bundle.entities
        .filter((entity) => entity.persistence !== 'system' && !entity.serviceManaged)
        .map((entity) => entity.key)
        .sort(),
    };
  }

  async save(entries: NavigationAuthoringEntry[] | null): Promise<void> {
    if (this.draft.conflicts.value.length) throw new LocalizedError('configurationConflicts');
    const generation = this.draft.generation;
    let session = this.draft.session.value;
    if (!session) {
      await this.load();
      this.assertCurrent(generation);
      session = this.draft.session.value;
    }
    if (!session) throw new LocalizedError('settingsConfigurationIsNotReadyToSave');

    if (!this.draft.beginLayoutEditing() || this.draft.busy.value)
      throw new LocalizedError('settingsWaitForTheOtherSettingsToSave');
    this.draft.change({ ...session.snapshot, navigation: entries ? cloneJson(entries) : null });
  }
  private assertCurrent(generation: number): void {
    if (generation !== this.draft.generation)
      throw new DOMException('Configuration account changed', 'AbortError');
  }
}
