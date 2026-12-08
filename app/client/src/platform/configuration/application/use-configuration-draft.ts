import { LocalizedError } from '@core/i18n/localized-error';
import { computed, ref, watch, type Ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { configurationPort } from '../ports';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { invalidateConfiguration } from '@core/query/invalidation';
import { presentationFilters, refreshPresentation } from '@core/query/presentation-invalidation';
import { changedResources } from './changed-resources';
import { DraftConflictError } from './draft-session';
import { sameConfiguration } from './configuration-snapshot';
import type {
  ConfigurationBundle,
  EntitySource,
  FieldSource,
  LifecycleTarget,
  LifecycleOperation,
} from './contracts';
import type { ConfigurationDraftState } from './configuration-draft-state';
import { sharedQueryState } from '@core/query/shared-query-state';
import { ApiError } from '@core/http/errors';
import type { ConfigurationConflict } from './configuration-rebase';

import type { LayoutField } from './configuration-api';
import { setEntity, setEntityField } from './source-operations';

type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

interface AutosaveCoordinator {
  status: Ref<SaveStatus>;
  error: Ref<unknown>;
  schedule(): void;
  flush(
    allowRecovery?: boolean,
    layoutField?: LayoutField,
    publishEditor?: boolean,
  ): Promise<boolean>;
  recover(): Promise<boolean>;
  saveConfirmed(
    update: (published: ConfigurationBundle) => ConfigurationBundle,
    expectedRevision?: string,
    layoutField?: LayoutField,
  ): Promise<void>;
  lifecycle(
    target: LifecycleTarget,
    operation: LifecycleOperation,
    confirmation: string,
  ): Promise<boolean>;
}

const coordinators = new WeakMap<ConfigurationDraftState, AutosaveCoordinator>();

export const useConfigurationDraft = sharedQueryState((queryGeneration) => {
  const ports = requireInjection(configurationPort);
  const api = ports.api;
  const state = ports.draft;
  const cache = useQueryClient();
  const labels = useLabels();
  const notices = useNotifications();
  const loaded = useQuery({
    queryKey: computed(() => {
      void queryGeneration.value;
      return ['configuration', 'export'];
    }),
    queryFn: ({ signal }) => api.export(signal),
  });
  const capabilities = useQuery({
    queryKey: computed(() => {
      void queryGeneration.value;
      return ['configuration', 'editor'];
    }),
    queryFn: ({ signal }) => api.editor(signal),
  });

  const bundle = computed(() => state.session.value?.snapshot);
  const dirty = computed(() => state.session.value?.dirty ?? false);
  useDraftUnloadGuard(() => dirty.value || state.dashboard.dirty.value || state.busy.value);
  const plan = computed(() => state.session.value?.plan);

  let coordinator = coordinators.get(state);
  if (!coordinator) {
    const status = ref<SaveStatus>('idle');
    const error = ref<unknown>('');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let rerun = false;
    let needsRebase = false;
    state.onReset(() => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      running = false;
      rerun = false;
      needsRebase = false;
      status.value = 'idle';
      error.value = '';
    });

    const refreshBaseline = async (generation: number) => {
      const latest = await api.export();
      if (generation !== state.generation) return false;
      const merged = state.rebase(latest.revision, latest.bundle);
      cache.setQueryData(['configuration', 'export'], latest);
      needsRebase = false;
      return merged;
    };

    const recover = async (): Promise<boolean> => {
      if (running) return false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      const generation = state.generation;
      running = true;
      state.busy.value = true;
      try {
        const merged = await refreshBaseline(generation);
        if (generation !== state.generation) return false;
        error.value = merged ? '' : labels.t('configurationConflicts');
        status.value = merged ? 'idle' : 'error';
        return merged;
      } catch (cause) {
        if (generation !== state.generation) return false;
        error.value = cause;
        status.value = 'error';
        return false;
      } finally {
        if (generation === state.generation) {
          running = false;
          state.busy.value = false;
        }
      }
    };

    const flush = async (
      allowRecovery = true,
      layoutField?: LayoutField,
      publishEditor = false,
    ): Promise<boolean> => {
      if (state.layoutEditing.value && !publishEditor) return true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (running) {
        rerun = true;
        return false;
      }
      if (state.conflicts.value.length) {
        status.value = 'error';
        error.value = labels.t('configurationConflicts');
        return false;
      }
      if (needsRebase && allowRecovery && !(await recover())) return false;
      const session = state.session.value;
      if (!session?.dirty) {
        status.value = 'saved';
        return true;
      }

      running = true;
      state.busy.value = true;
      status.value = 'saving';
      error.value = '';
      const source = session.snapshot;
      const revision = session.revision;
      const generation = state.generation;
      try {
        const fields = publishEditor
          ? state.layoutFields.filter(([object, field]) => {
              const current = source.entities.find((item) => item.key === object);
              return !!current?.fields[field];
            })
          : [];
        const result = await api.saveResources(
          source,
          revision,
          session.published,
          fields.length ? fields : layoutField ? [layoutField] : undefined,
        );
        if (generation !== state.generation) return false;
        const latest = state.session.value?.snapshot;
        const changedWhileSaving = latest !== undefined && !sameConfiguration(latest, source);

        const applied = result.bundle ?? source;
        state.replace(result.revision, applied);
        if (changedWhileSaving && latest) state.change(latest);
        cache.setQueryData(['configuration', 'export'], {
          revision: result.revision,
          bundle: applied,
        });
        const filters = presentationFilters(
          Object.keys(changedResources(session.published, applied)),
        );
        if (filters) {
          await refreshPresentation(cache, filters);
        } else if (publishEditor) {
          await Promise.all([
            invalidateConfiguration(cache),
            cache.invalidateQueries({ queryKey: ['task-list-location'] }),
          ]);
        } else void invalidateConfiguration(cache);
        status.value = changedWhileSaving ? 'pending' : 'saved';
        if (changedWhileSaving) rerun = true;
        return true;
      } catch (cause) {
        if (generation !== state.generation) return false;
        needsRebase =
          cause instanceof DraftConflictError ||
          (cause instanceof ApiError &&
            (cause.status === 409 ||
              (publishEditor && (cause.status === 0 || cause.status >= 500))));
        rerun = false;
        error.value = cause instanceof DraftConflictError ? labels.t('planStale') : cause;
        status.value = 'error';
        return false;
      } finally {
        if (generation === state.generation) {
          running = false;
          state.busy.value = false;
          if (rerun) {
            rerun = false;
            timer = setTimeout(() => void flush(), 120);
          }
        }
      }
    };

    const schedule = () => {
      error.value = '';
      status.value = 'pending';
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void flush(), 180);
    };

    const saveConfirmed: AutosaveCoordinator['saveConfirmed'] = async (
      update,
      expectedRevision,
      layoutField,
    ) => {
      if (running || state.busy.value) throw new LocalizedError('metadataSavingRetry');
      const generation = state.generation;
      if (timer) clearTimeout(timer);
      timer = undefined;
      running = true;
      state.busy.value = true;
      try {
        if (needsRebase) await refreshBaseline(generation);
        const session = state.session.value;
        if (
          generation !== state.generation ||
          !session ||
          state.conflicts.value.length ||
          (expectedRevision && session.revision !== expectedRevision)
        )
          throw new LocalizedError('metadataFieldChanged');
        const source = update(session.published);
        const revision = session.revision;
        const result = await api.saveResources(
          source,
          revision,
          session.published,
          layoutField ? [layoutField] : undefined,
        );
        if (generation !== state.generation) throw new DraftConflictError();
        const applied = result.bundle ?? source;
        if (!state.rebase(result.revision, applied)) {
          status.value = 'error';
          error.value = labels.t('configurationConflicts');
        }
        cache.setQueryData(['configuration', 'export'], {
          revision: result.revision,
          bundle: applied,
        });
        void invalidateConfiguration(cache);
      } catch (cause) {
        const stale =
          cause instanceof DraftConflictError ||
          (cause instanceof ApiError && cause.status === 409);
        if (generation === state.generation) {
          needsRebase =
            stale || (cause instanceof ApiError && (cause.status === 0 || cause.status >= 500));
          if (stale) {
            try {
              await refreshBaseline(generation);
            } catch {
              throw new Error(labels.t('metadataRefreshFailed'));
            }
          }
        }
        if (stale) throw new LocalizedError('metadataFieldChanged');
        throw cause;
      } finally {
        if (generation === state.generation) {
          if (timer) clearTimeout(timer);
          timer = undefined;
          running = false;
          rerun = false;
          state.busy.value = false;
          if (
            !state.layoutEditing.value &&
            !state.conflicts.value.length &&
            state.session.value?.dirty
          )
            timer = setTimeout(() => void flush(), 180);
        }
      }
    };

    const lifecycle = async (
      target: LifecycleTarget,
      operation: LifecycleOperation,
      confirmation: string,
    ): Promise<boolean> => {
      const generation = state.generation;
      if (state.busy.value || !(await flush())) return false;
      if (generation !== state.generation || running || state.busy.value) return false;
      const revision = state.session.value?.revision;
      if (!revision) return false;
      // Share the autosave lock: edits may continue, but no publish can overtake
      // this lifecycle mutation or use its previous revision.
      if (timer) clearTimeout(timer);
      timer = undefined;
      running = true;
      rerun = false;
      state.busy.value = true;
      status.value = 'saving';
      let committed = false;
      try {
        const result = await api.lifecycle(target, operation, revision, confirmation);
        if (generation !== state.generation) return false;
        const merged = state.rebase(result.revision, result.bundle);
        committed = true;
        needsRebase = false;
        cache.setQueryData(['configuration', 'export'], {
          revision: result.revision,
          bundle: result.bundle,
        });
        status.value = merged ? (state.session.value?.dirty ? 'pending' : 'saved') : 'error';
        error.value = merged ? '' : labels.t('configurationConflicts');
        await invalidateConfiguration(cache);
        return true;
      } catch (cause) {
        if (generation !== state.generation) return false;
        // A lost response can mean the mutation committed. Read its authoritative
        // baseline before the next save instead of republishing the old bundle.
        needsRebase = true;
        status.value = 'error';
        error.value = cause;
        notices.error(cause);
        return false;
      } finally {
        if (generation === state.generation) {
          if (timer) clearTimeout(timer);
          timer = undefined;
          running = false;
          rerun = false;
          state.busy.value = false;
          if (committed && !state.conflicts.value.length && state.session.value?.dirty) schedule();
        }
      }
    };

    coordinator = { status, error, schedule, flush, recover, lifecycle, saveConfirmed };
    coordinators.set(state, coordinator);
  }
  const autosave = coordinator;
  if (!autosave) throw new LocalizedError('metadataAutosaveUnavailable');

  watch(
    loaded.data,
    (value) => {
      if (!value) return;
      state.synchronize(value.revision, value.bundle);
    },
    { immediate: true },
  );

  function change(next: ConfigurationBundle) {
    state.change(next);
    if (!state.layoutEditing.value) autosave.schedule();
  }

  async function reload() {
    return autosave.recover();
  }

  async function preview() {
    const draft = state.session.value;
    if (!draft || state.busy.value || state.conflicts.value.length) return;
    state.busy.value = true;
    const source = draft.bundle;
    const generation = state.generation;
    try {
      const result = await api.plan(source);
      if (generation !== state.generation) return;
      state.remember(result, source);
    } catch (error) {
      if (generation !== state.generation) return;
      notices.error(error instanceof DraftConflictError ? labels.t('planStale') : error);
    } finally {
      if (generation === state.generation) state.busy.value = false;
    }
  }

  async function publish() {
    const draft = state.session.value;
    if (!draft || state.busy.value || state.conflicts.value.length) return;
    state.busy.value = true;
    const generation = state.generation;
    try {
      const prepared = draft.publication();
      const result = await api.publish(prepared.bundle, prepared.revision, prepared.digest);
      if (generation !== state.generation) return;
      const applied = result.bundle ?? prepared.bundle;
      state.replace(result.revision, applied);
      cache.setQueryData(['configuration', 'export'], {
        revision: result.revision,
        bundle: applied,
      });
      void invalidateConfiguration(cache);
      notices.success('published');
    } catch (error) {
      if (generation !== state.generation) return;
      notices.error(error instanceof DraftConflictError ? labels.t('planRequired') : error);
    } finally {
      if (generation === state.generation) state.busy.value = false;
    }
  }

  /**
   * User-facing save operation. The server still keeps its plan/publish fencing,
   * but that protocol is an implementation detail rather than an extra editor step.
   */
  async function save(
    next?: ConfigurationBundle,
    expectedRevision?: string,
    options: { restoreOnFailure?: boolean; layoutField?: LayoutField } = {},
  ): Promise<boolean> {
    const generation = state.generation;
    if (expectedRevision && state.session.value?.revision !== expectedRevision) {
      autosave.error.value = labels.t('planStale');
      autosave.status.value = 'error';
      return false;
    }
    if (state.layoutEditing.value) {
      if (!state.session.value || state.busy.value || state.conflicts.value.length) return false;
      if (options.layoutField) state.stageLayoutField(options.layoutField);
      if (next) state.change(next);
      return true;
    }
    const previous = state.session.value;
    const restore = options.restoreOnFailure === true && next !== undefined;
    if (restore && (!previous || previous.dirty || state.busy.value)) {
      autosave.error.value = labels.t('planStale');
      autosave.status.value = 'error';
      return false;
    }
    const baseline =
      restore && previous ? { revision: previous.revision, bundle: previous.bundle } : undefined;
    const candidate = next ? JSON.stringify(next) : undefined;
    if (next) state.change(next);
    const saved = await autosave.flush(!restore, options.layoutField);
    if (generation !== state.generation) return false;
    if (
      !saved &&
      baseline &&
      state.session.value?.revision === baseline.revision &&
      JSON.stringify(state.session.value.bundle) === candidate
    )
      state.replace(baseline.revision, baseline.bundle);
    return saved;
  }

  async function lifecycle(
    target: LifecycleTarget,
    operation: LifecycleOperation,
    confirmation = '',
  ) {
    return autosave.lifecycle(target, operation, confirmation);
  }
  return {
    layoutEditing: state.layoutEditing,
    dashboard: state.dashboard,
    configurationPublished: state.configurationPublished,
    async beginLayoutEditing() {
      if (state.beginLayoutEditing()) return true;
      return (await autosave.flush()) && state.beginLayoutEditing();
    },
    async saveLayoutEditing() {
      if (!state.layoutEditing.value || state.busy.value) return false;
      const generation = state.generation;
      const publishingConfiguration = !!state.session.value?.dirty;
      if (
        (publishingConfiguration || state.conflicts.value.length) &&
        (!(await autosave.flush(true, undefined, true)) || state.session.value?.dirty)
      )
        return false;
      if (generation !== state.generation || !state.layoutEditing.value) return false;
      if (publishingConfiguration) state.configurationPublished.value = true;
      state.busy.value = true;
      try {
        if (
          !(await state.dashboard.save()) ||
          generation !== state.generation ||
          state.session.value?.dirty
        )
          return false;
      } finally {
        if (generation === state.generation) state.busy.value = false;
      }
      state.finishLayoutEditing(false);
      return true;
    },
    cancelLayoutEditing() {
      if (state.busy.value) return false;
      state.finishLayoutEditing(true);
      autosave.error.value = '';
      autosave.status.value = 'idle';
      return true;
    },
    conflicts: state.conflicts,
    resolveConflict: async (conflict: ConfigurationConflict, side: 'local' | 'remote') => {
      state.resolve(conflict, side);
      if (!state.conflicts.value.length) return autosave.flush();
      return false;
    },
    lifecycle,
    loaded,
    capabilities,
    bundle,
    dirty,
    plan,
    busy: state.busy,
    change,
    reload,
    preview,
    publish,
    save,
    saveIndexes(previous: EntitySource, next: EntitySource) {
      return autosave.saveConfirmed((published) => {
        const owner = published.entities.find((entity) => entity.key === previous.key);
        if (!owner || !sameConfiguration(owner.indexes ?? [], previous.indexes ?? []))
          throw new LocalizedError('metadataFieldChanged');
        return setEntity(published, { ...owner, indexes: next.indexes });
      }, state.session.value?.revision);
    },
    saveField(
      objectKey: string,
      key: string,
      field: FieldSource,
      label: string,
      locale: string,
      options: { revision?: string; layoutField?: boolean; unique?: boolean } = {},
    ) {
      return autosave.saveConfirmed(
        (published) => setEntityField(published, objectKey, key, field, label, locale, options),
        options.revision,
        options.layoutField ? [objectKey, key] : undefined,
      );
    },
    saveStatus: autosave.status,
    saveError: autosave.error,
    revision: computed(() => state.session.value?.revision),
  };
}, 'configuration');
