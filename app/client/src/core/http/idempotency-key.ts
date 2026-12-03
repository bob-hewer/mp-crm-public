/** Command replay expires seven days after this timestamp, even after ledger cleanup. */
export function createCommandKey(): string {
  const issued = Math.floor(Date.now() / 1000);
  return `v1.${issued}.${crypto.randomUUID().replaceAll('-', '')}`;
}
