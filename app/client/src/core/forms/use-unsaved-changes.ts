import { inject, onScopeDispose, ref } from 'vue';
import { useRouter, type RouteLocationNormalized } from 'vue-router';
import { pageIdentity } from '@core/routing/routes';
import { sessionPort } from '@core/runtime/ports';
import { useDraftUnloadGuard } from './use-draft-unload-guard';
import { provideOverlayScope } from '@core/ui/overlay-scope';

/** One pending departure, resolved only after a successful save or explicit cancellation. */
export function useUnsavedChanges(options: {
  dirty: () => boolean;
  busy: () => boolean;
  save: () => Promise<boolean>;
  settle?: () => Promise<void> | undefined;
  sameSession?: (to: RouteLocationNormalized, from: RouteLocationNormalized) => boolean;
}) {
  const open = ref(false);
  const saving = ref(false);
  useDraftUnloadGuard(() => options.dirty() || options.busy() || saving.value);
  const coordinator = inject(sessionPort)?.coordinator;
  const initialSession = coordinator?.current();
  const initialActor = initialSession?.authenticated ? initialSession.user.id : undefined;
  const initialBoundaryRevision = coordinator?.sessionBoundaryRevision();
  let pending: Promise<boolean> | undefined;
  let settling = false;
  let resolve: ((allowed: boolean) => void) | undefined;

  function sessionChanged(): boolean {
    if (!coordinator) return false;
    if (
      coordinator.isLogoutPending() ||
      coordinator.sessionBoundaryRevision() !== initialBoundaryRevision
    )
      return true;
    const current = coordinator.current();
    const currentActor = current?.authenticated ? current.user.id : undefined;
    return currentActor !== initialActor;
  }

  function finish(allowed: boolean) {
    open.value = false;
    resolve?.(allowed);
    resolve = undefined;
    pending = undefined;
  }
  async function requestOwnLeave(): Promise<boolean> {
    // Repeated clicks must not enqueue multiple navigation/close actions.
    if (pending || settling) return false;
    const flush = options.dirty() ? options.settle?.() : undefined;
    if (flush) {
      settling = true;
      try {
        await flush;
      } finally {
        settling = false;
      }
    }
    if (options.busy()) return false;
    if (!options.dirty()) return true;
    open.value = true;
    pending = new Promise<boolean>((done) => (resolve = done));
    return pending;
  }
  function cancel() {
    if (!saving.value) finish(false);
  }
  function discard() {
    if (!saving.value && !options.busy()) finish(true);
  }
  async function saveAndLeave() {
    if (saving.value || options.busy()) return;
    saving.value = true;
    try {
      // Failed validation/save keeps the editor mounted with its draft and errors.
      finish(await options.save());
    } finally {
      saving.value = false;
    }
  }
  // Explicit close/replacement must include teleported child editors. Router
  // navigation already visits every editor's guard, so it checks each one once.
  const scope = provideOverlayScope(false, requestOwnLeave);
  const removeGuard = useRouter().beforeEach((to, from) =>
    sessionChanged() || options.sameSession?.(to, from) || pageIdentity(to) === pageIdentity(from)
      ? true
      : requestOwnLeave(),
  );
  onScopeDispose(() => {
    removeGuard();
    finish(false);
  });
  return { open, saving, requestLeave: scope.requestLeave, cancel, discard, saveAndLeave };
}
