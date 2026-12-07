import { useWebSocket } from '@vueuse/core';

export interface LiveTransport {
  readonly socket: WebSocket | undefined;
  open(): void;
  close(): void;
}

export function createLiveTransport(
  endpoint: string,
  message: (socket: WebSocket, event: MessageEvent<unknown>) => void,
  disconnected: (socket: WebSocket, event: CloseEvent) => void,
): LiveTransport {
  let active = true;
  const connection = useWebSocket(endpoint, {
    immediate: false,
    autoConnect: false,
    autoClose: false,
    autoReconnect: { delay: 5000, retries: -1 },
    onMessage(socket, event) {
      // VueUse retains the closed socket until the next open.
      if (active && connection.status.value === 'OPEN' && connection.ws.value === socket)
        message(socket, event);
    },
    onDisconnected(socket, event) {
      if (active && connection.ws.value === socket) disconnected(socket, event);
    },
  });
  const online = () => {
    if (active && connection.status.value === 'CLOSED') connection.open();
  };
  window.addEventListener('online', online);
  return {
    get socket() {
      return active && connection.status.value !== 'CLOSED' ? connection.ws.value : undefined;
    },
    open: connection.open,
    close() {
      active = false;
      window.removeEventListener('online', online);
      // Preserve the empty Close frame. VueUse defaults to 1000, but its
      // subsequent close only disposes state once the socket is closing.
      connection.ws.value?.close();
      connection.close();
    },
  };
}
