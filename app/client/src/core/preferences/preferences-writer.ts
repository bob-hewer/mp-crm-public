import { translateUi } from '@core/i18n/ui-text';
import { computed, ref, shallowRef } from 'vue';
import type { QueryClient } from '@tanstack/vue-query';
import type { Session } from '@core/auth/contracts';
import { ApiError } from '@core/http/errors';
import { cloneJson } from '@core/value/clone-json';
import { initialAppearance, type Preferences } from './contracts';
import type { PreferencesApi } from './preferences-api';
import type { RelatedTablePreferences } from './record-preferences';
import type { DashboardDocument } from '@core/analytics/dashboard-contracts';

type Snapshot = { version: number; values: Preferences };
export function latestPreferencesSnapshot(previous: unknown, incoming: unknown): unknown {
  if (
    previous &&
    typeof previous === 'object' &&
    'version' in previous &&
    incoming &&
    typeof incoming === 'object' &&
    'version' in incoming &&
    typeof previous.version === 'number' &&
    typeof incoming.version === 'number' &&
    previous.version >= incoming.version
  )
    return previous;
  return incoming;
}
type Edit = { path: string[]; base: unknown; value: unknown; serial: number };
export type PreferenceConflict = { path: string; local: unknown; remote: unknown };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function at(value: unknown, path: string[]): unknown {
  for (const key of path)
    value =
      value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return value;
}
function put(values: Preferences, path: string[], value: unknown): void {
  let cursor = values as unknown as Record<string, unknown>;
  for (const key of path.slice(0, -1)) {
    const child = cursor[key];
    cursor[key] = child && typeof child === 'object' ? { ...child } : {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  if (value === undefined) delete cursor[path.at(-1)!];
  else cursor[path.at(-1)!] = cloneJson(value);
}

/** One revision/patch queue per Query runtime. Route disposal never owns pending saves. */
export class PreferencesWriter {
  readonly pending = shallowRef<Edit[]>([]);
  readonly saving = ref(false);
  readonly error = shallowRef<unknown>();
  readonly conflicts = shallowRef<PreferenceConflict[]>([]);
  readonly dirty = computed(() => this.pending.value.length > 0);
  private timer?: ReturnType<typeof setTimeout>;
  private flight?: Promise<boolean>;
  private generation = 0;
  private serial = 0;
  constructor(
    private readonly cache: QueryClient,
    private readonly api: PreferencesApi,
  ) {
    let actor = this.actor();
    cache.getQueryCache().subscribe((event) => {
      if (
        event.query.queryKey[0] === 'session' &&
        (event.type === 'removed' || actor !== this.actor())
      ) {
        this.reset();
        actor = this.actor();
      }
    });
  }
  private actor(): string | undefined {
    const session = this.cache.getQueryData<Session>(['session']);
    return session?.authenticated ? session.user.id : undefined;
  }
  private reset() {
    this.generation++;
    clearTimeout(this.timer);
    this.pending.value = [];
    this.conflicts.value = [];
    this.error.value = undefined;
    this.flight = undefined;
    this.saving.value = false;
  }
  private accept(snapshot: Snapshot): Snapshot {
    return this.cache.setQueryData<Snapshot>(
      ['preferences'],
      (current) => latestPreferencesSnapshot(current, snapshot) as Snapshot,
    )!;
  }
  values(base: Preferences = initialAppearance): Preferences {
    const result = { ...base };
    for (const edit of this.pending.value) put(result, edit.path, edit.value);
    return result;
  }
  /** Explicit editor publication stays outside the autosave queue, including on failure. */
  async saveDashboard(
    dashboard: DashboardDocument,
    baseline: Preferences['dashboard'],
  ): Promise<void> {
    const generation = this.generation;
    const actor = this.actor();
    const ensureActor = () => {
      if (!actor || actor !== this.actor() || generation !== this.generation)
        throw new Error(translateUi('preferencesUserSessionChanged'));
    };
    ensureActor();
    if (this.flight) await this.flight;
    ensureActor();
    const latest = await this.api.get();
    ensureActor();
    const current = this.accept(latest);
    if (same(current.values.dashboard, dashboard)) return;
    if (!same(current.values.dashboard, baseline))
      throw new Error(translateUi('preferencesTheHomePageWasChangedInAnother'));
    const result = await this.api.save(current.version, { ...current.values, dashboard });
    ensureActor();
    this.accept(result);
  }
  patch(patch: Partial<Preferences>, baseline?: Preferences): void {
    if (!this.actor()) return;
    const base =
      baseline ?? this.cache.getQueryData<Snapshot>(['preferences'])?.values ?? initialAppearance;
    const entries = new Map(this.pending.value.map((edit) => [JSON.stringify(edit.path), edit]));
    const add = (path: string[], value: unknown) => {
      const key = JSON.stringify(path);
      const previous = entries.get(key);
      entries.set(key, {
        path,
        value: value === undefined ? undefined : cloneJson(value),
        base: previous ? previous.base : at(base, path),
        serial: ++this.serial,
      });
    };
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'sidebarFolders' && value && typeof value === 'object') {
        for (const [folderId, isOpen] of Object.entries(value)) add([key, folderId], isOpen);
      } else if (key === 'records' && value && typeof value === 'object') {
        for (const [object, settings] of Object.entries(value)) {
          for (const [setting, selected] of Object.entries(settings)) {
            if (setting === 'relatedTables' && selected) {
              for (const [scope, table] of Object.entries(
                selected as Record<string, RelatedTablePreferences>,
              )) {
                for (const [property, item] of Object.entries(table))
                  add([key, object, setting, scope, property], item);
              }
            } else add([key, object, setting], selected);
          }
        }
      } else add([key], value);
    }
    this.pending.value = [...entries.values()];
    clearTimeout(this.timer);
    if (!this.error.value) this.timer = setTimeout(() => void this.flush(), 180);
  }
  async retry(): Promise<boolean> {
    if (this.flight) await this.flight;
    const generation = this.generation;
    const actor = this.actor();
    if (!actor) return false;
    try {
      const current = await this.api.get();
      if (generation !== this.generation || actor !== this.actor()) return false;
      this.accept(current);
      this.error.value = undefined;
      return this.flush();
    } catch (error) {
      if (generation === this.generation) this.error.value = error;
      return false;
    }
  }
  resolve(path: string, side: 'local' | 'remote'): void {
    const current = this.cache.getQueryData<Snapshot>(['preferences']);
    if (!current) return;
    this.pending.value = this.pending.value.flatMap((edit) =>
      edit.path.join('.') !== path
        ? [edit]
        : side === 'remote'
          ? []
          : [{ ...edit, base: at(current.values, edit.path) }],
    );
    this.conflicts.value = this.conflicts.value.filter((item) => item.path !== path);
    if (!this.conflicts.value.length) {
      this.error.value = undefined;
      void this.flush();
    }
  }
  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.flight) return this.flight;
    const generation = this.generation;
    const actor = this.actor();
    if (!actor || this.conflicts.value.length) return Promise.resolve(false);
    const active = () => generation === this.generation && actor === this.actor();
    this.saving.value = true;
    this.flight = (async () => {
      let refreshed = false;
      try {
        while (active() && this.pending.value.length) {
          let current = this.cache.getQueryData<Snapshot>(['preferences']);
          if (!current) {
            current = await this.api.get();
            if (!active()) return false;
            current = this.accept(current);
          }
          const edits = this.pending.value;
          this.conflicts.value = edits.flatMap((edit) => {
            const remote = at(current.values, edit.path);
            return same(remote, edit.base) || same(remote, edit.value)
              ? []
              : [{ path: edit.path.join('.'), local: edit.value, remote }];
          });
          if (this.conflicts.value.length) return false;
          const values = { ...current.values };
          for (const edit of edits) put(values, edit.path, edit.value);
          let result: Snapshot;
          try {
            result = same(values, current.values)
              ? current
              : await this.api.save(current.version, values);
          } catch (error) {
            if (!active()) return false;
            if (!(error instanceof ApiError && error.status === 409) || refreshed) throw error;
            const latest = await this.api.get();
            if (!active()) return false;
            this.accept(latest);
            refreshed = true;
            continue;
          }
          if (!active()) return false;
          const sent = new Map(edits.map((edit) => [JSON.stringify(edit.path), edit]));
          this.pending.value = this.pending.value.flatMap((edit) => {
            const prior = sent.get(JSON.stringify(edit.path));
            return prior?.serial === edit.serial
              ? []
              : [{ ...edit, base: prior ? prior.value : edit.base }];
          });
          this.accept(result);
          this.error.value = undefined;
        }
        return active();
      } catch (error) {
        if (active()) this.error.value = error;
        return false;
      } finally {
        if (active()) {
          this.saving.value = false;
        }
      }
    })().finally(() => {
      if (generation === this.generation) this.flight = undefined;
    });
    return this.flight;
  }
}
const writers = new WeakMap<QueryClient, PreferencesWriter>();
export function preferencesWriter(cache: QueryClient, api: PreferencesApi): PreferencesWriter {
  let writer = writers.get(cache);
  if (!writer) {
    writer = new PreferencesWriter(cache, api);
    writers.set(cache, writer);
  }
  return writer;
}
