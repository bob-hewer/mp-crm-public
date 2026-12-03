import { computed, ref, shallowRef } from 'vue';
import { cloneJson } from '@core/value/clone-json';
import { dashboardSchema, initialDashboard, type DashboardDocument } from './dashboard-contracts';
import type { Preferences } from '@core/preferences/contracts';
import type { PreferencesWriter } from '@core/preferences/preferences-writer';

/** Personal layout kept across routes until the shared editor saves or discards it. */
export class DashboardLayoutDraft {
  readonly document = ref<DashboardDocument>();
  readonly error = shallowRef<unknown>();
  private readonly baseline = ref('');
  private persist?: (value: DashboardDocument) => Promise<void>;
  readonly dirty = computed(
    () => !!this.document.value && JSON.stringify(this.document.value) !== this.baseline.value,
  );

  begin(
    values: Preferences,
    writer: Pick<PreferencesWriter, 'saveDashboard'>,
    initial?: DashboardDocument,
  ) {
    if (this.document.value) return;
    const saved = values.dashboard ?? initialDashboard();
    this.baseline.value = JSON.stringify(saved);
    let previous = values.dashboard;
    this.persist = async (value) => {
      await writer.saveDashboard(value, previous);
      previous = value;
    };
    this.document.value = cloneJson(initial ?? saved);
  }
  async save(): Promise<boolean> {
    if (!this.dirty.value || !this.document.value || !this.persist) return true;
    const persist = this.persist;
    const serialized = JSON.stringify(this.document.value);
    try {
      await persist(dashboardSchema.parse({ ...this.document.value, filters: {} }));
      if (persist !== this.persist) return false;
      this.error.value = undefined;
      this.baseline.value = serialized;
      return !this.dirty.value;
    } catch (error) {
      if (persist === this.persist) this.error.value = error;
      return false;
    }
  }
  reset() {
    this.document.value = undefined;
    this.persist = undefined;
    this.error.value = undefined;
  }
}
