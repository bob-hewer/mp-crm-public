import { translateUi } from '@core/i18n/ui-text';
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import { fieldEditingPort, type Participation, occupiedMessage } from './field-editing';
import { fieldAddressKey, type FieldAddress } from './field-highlight';

/** Shared editing lifecycle; drivers retain their existing focus and display behavior. */
export function useFieldEditing(address: () => FieldAddress | undefined, revoke: () => void) {
  const service = inject(fieldEditingPort, undefined);
  const participant = ref<Participation>();
  const message = ref('');
  const state = computed(() => {
    const current = address();
    return current && service?.states.get(fieldAddressKey(current));
  });
  let unwatch: (() => void) | undefined;
  function end() {
    if (participant.value) service?.end(participant.value);
    participant.value = undefined;
  }
  watch(
    () => address() && fieldAddressKey(address()!),
    () => {
      end();
      unwatch?.();
      message.value = '';
      const current = address();
      unwatch = current && service?.watch(current);
    },
    { immediate: true },
  );
  watch(
    () => participant.value?.revoked,
    (revoked) => {
      if (!revoked) return;
      message.value = occupiedMessage;
      end();
      revoke();
    },
    { flush: 'sync' },
  );
  watch(
    () => participant.value?.cancelled,
    (cancelled) => {
      if (!cancelled) return;
      end();
      revoke();
    },
    { flush: 'sync' },
  );
  watch(
    [state, message],
    ([current, notice]) => {
      if (
        notice === occupiedMessage &&
        current &&
        current.exclusive === null &&
        current.editors.length === 0
      )
        message.value = '';
    },
    { flush: 'sync' },
  );
  function begin() {
    if (
      !participant.value ||
      service?.participants.get(fieldAddressKey(participant.value.address)) !== participant.value
    ) {
      message.value = '';
      const current = address();
      if (current && service) participant.value = service.begin(current);
    }
  }
  onBeforeUnmount(() => {
    end();
    unwatch?.();
  });
  return {
    begin,
    end,
    participant,
    message: computed(() =>
      message.value === occupiedMessage
        ? translateUi('fieldsAnotherUserIsEditingThisField')
        : message.value,
    ),
    service,
    state,
  };
}
