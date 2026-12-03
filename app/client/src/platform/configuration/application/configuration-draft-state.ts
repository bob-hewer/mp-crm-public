import { ref, shallowRef, triggerRef } from 'vue';
import { DashboardLayoutDraft } from '@core/analytics/dashboard-layout-draft';
import type { LayoutField } from './configuration-api';
import { DraftSession } from './draft-session';
import type { ConfigurationBundle, PreparedPlan } from './contracts';
import type { RequestEpoch } from '@core/http/request-epoch';
import { resolveConfigurationConflict, type ConfigurationConflict } from './configuration-rebase';

/** Route-independent authoring state for one browser configuration workspace. */
export class ConfigurationDraftState {
  readonly dashboard = new DashboardLayoutDraft();
  readonly configurationPublished = ref(false);
  readonly layoutEditing = ref(false);
  private readonly addedFields = new Map<string, LayoutField>();
  get layoutFields(): LayoutField[] {
    return [...this.addedFields.values()];
  }
  beginLayoutEditing(): boolean {
    if (this.layoutEditing.value) return true;
    if (this.busy.value || this.session.value?.dirty) return false;
    this.addedFields.clear();
    this.layoutEditing.value = true;
    this.configurationPublished.value = false;
    return true;
  }
  stageLayoutField(field: LayoutField) {
    this.addedFields.set(JSON.stringify(field), field);
  }
  finishLayoutEditing(discard: boolean) {
    if (!this.layoutEditing.value) return;
    const session = this.session.value;
    if (discard && session) this.replace(session.revision, session.published);
    this.addedFields.clear();
    this.layoutEditing.value = false;
    this.dashboard.reset();
  }
  readonly session = shallowRef<DraftSession>();
  readonly busy = ref(false);
  readonly conflicts = shallowRef<ConfigurationConflict[]>([]);
  private revision = 0;
  private readonly resetListeners = new Set<() => void>();
  constructor(epoch?: RequestEpoch) {
    epoch?.onAdvance(() => this.reset());
  }
  get generation(): number {
    return this.revision;
  }
  onReset(listener: () => void): void {
    this.resetListeners.add(listener);
  }
  reset(): void {
    this.dashboard.reset();
    this.revision++;
    this.layoutEditing.value = false;
    this.addedFields.clear();
    this.session.value = undefined;
    this.conflicts.value = [];
    this.busy.value = false;
    for (const listener of this.resetListeners) listener();
  }

  synchronize(revision: string, bundle: ConfigurationBundle): void {
    const current = this.session.value;
    if (!current || (!current.dirty && current.revision !== revision))
      this.session.value = new DraftSession(revision, bundle);
  }

  replace(revision: string, bundle: ConfigurationBundle): void {
    this.conflicts.value = [];
    this.session.value = new DraftSession(revision, bundle);
  }
  rebase(revision: string, bundle: ConfigurationBundle): boolean {
    if (this.conflicts.value.length) return false;
    const current = this.session.value;
    if (!current?.dirty) {
      this.replace(revision, bundle);
      return true;
    }
    const next = current.rebase(revision, bundle);
    this.session.value = next.session;
    this.conflicts.value = next.conflicts;
    return next.conflicts.length === 0;
  }
  resolve(conflict: ConfigurationConflict, side: 'local' | 'remote'): void {
    if (!this.session.value || !this.conflicts.value.includes(conflict)) return;
    this.change(resolveConfigurationConflict(this.session.value.bundle, conflict, side));
    this.conflicts.value = this.conflicts.value.filter((item) => item !== conflict);
  }

  change(bundle: ConfigurationBundle): void {
    if (!this.session.value) return;
    this.session.value.change(bundle);
    triggerRef(this.session);
  }

  remember(plan: PreparedPlan, source: ConfigurationBundle): void {
    if (!this.session.value) return;
    this.session.value.remember(plan, source);
    triggerRef(this.session);
  }
}
