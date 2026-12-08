import { onScopeDispose, shallowReactive, useId } from 'vue';

/** A null duration keeps the message available until dismissed. */
export const pageMessageDurationMs = {
  success: 1_000,
  info: null,
  warning: 5_000,
  error: 5_000,
} as const;

type MessageColor = keyof typeof pageMessageDurationMs;
interface PageMessage {
  color: MessageColor;
  title: string;
  description?: string;
  sequence: number;
}

export const pageMessages = shallowReactive(new Map<string, PageMessage>());

/** One message per operation owner. Leaving its view also dismisses the message. */
export function usePageMessage() {
  const id = useId();
  let active = true;
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout>;
  function clear() {
    clearTimeout(timer);
    pageMessages.delete(id);
  }
  onScopeDispose(() => {
    active = false;
    clear();
  });
  return {
    id,
    clear,
    show(color: MessageColor, title: string, description?: string) {
      if (!active) return;
      clearTimeout(timer);
      pageMessages.set(id, { color, title, description, sequence: ++sequence });
      const duration = pageMessageDurationMs[color];
      if (duration !== null) timer = setTimeout(clear, duration);
    },
  };
}
