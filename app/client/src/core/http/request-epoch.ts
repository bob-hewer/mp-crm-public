/** Invalidates in-flight work at an account boundary, not merely cached values. */
export class RequestEpoch {
  private controller = new AbortController();
  private revision = 0;
  private readonly listeners = new Set<() => void>();
  onAdvance(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  get generation(): number {
    return this.revision;
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  advance(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }
  assertCurrent(generation: number): void {
    if (generation !== this.revision) {
      throw new DOMException('Session changed while the request was pending', 'AbortError');
    }
  }
}
