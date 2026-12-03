/** Retry an idempotent read receipt once while it belongs to the same user. */
export async function acknowledgeVisibleBatch(
  send: () => Promise<unknown>,
  current: () => boolean,
) {
  try {
    await send();
  } catch {
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    if (current()) await send();
  }
}
