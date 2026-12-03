import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { requireInjection } from '@core/runtime/injection';
import { identityPort } from '../ports';
import type { InvitationInfo } from './identity-api';

/** One card owns invitation readiness and its ephemeral link, including while Access is closed. */
export function useUserInvitation(record: () => RecordEnvelope | undefined) {
  const api = requireInjection(identityPort).identity;
  const state = shallowRef<InvitationInfo>();
  const busy = ref(false);
  const error = shallowRef<unknown>();
  let controller: AbortController | undefined;
  const canRenew = computed(
    () => state.value && !['activated', 'used', 'blocked'].includes(state.value.status),
  );

  async function load() {
    controller?.abort();
    controller = undefined;
    state.value = undefined;
    busy.value = false;
    error.value = undefined;
    const source = record();
    if (!source) return;
    const current = new AbortController();
    controller = current;
    try {
      const result = await api.invitation(source.id, current.signal);
      if (!current.signal.aborted) state.value = result;
    } catch (cause) {
      if (!current.signal.aborted) error.value = cause;
    }
  }

  async function renew() {
    const source = record();
    const current = controller;
    if (!source || !current || busy.value || !canRenew.value) return;
    busy.value = true;
    error.value = undefined;
    try {
      const grant = await api.renewInvitation(source.id, source.version);
      if (!current.signal.aborted)
        state.value = { status: 'active', url: grant.url, expiresAt: grant.expiresAt };
    } catch (cause) {
      if (!current.signal.aborted) error.value = cause;
    } finally {
      if (!current.signal.aborted) busy.value = false;
    }
  }

  watch(
    () => {
      const source = record();
      return source && [source.id, source.version];
    },
    load,
    { immediate: true, flush: 'sync' },
  );
  onScopeDispose(() => {
    controller?.abort();
    state.value = undefined;
  });
  return { state, busy, error, canRenew, renew };
}

export type UserInvitation = ReturnType<typeof useUserInvitation>;
