import type { RecordValues } from '@core/records/contracts';

export interface PreviewState {
  status: 'idle' | 'incomplete' | 'pending' | 'ready' | 'error';
  values: RecordValues;
  error?: unknown;
}

/** Owns only ephemeral requests; aborted/stale responses never enter server cache. */
export class DraftPreviewController {
  private generation = 0;
  private values: RecordValues = {};
  private timer?: ReturnType<typeof setTimeout>;
  private abort?: AbortController;
  constructor(private readonly publish: (state: PreviewState) => void) {}

  reset() {
    this.generation++;
    clearTimeout(this.timer);
    this.abort?.abort();
    this.values = {};
    this.publish({ status: 'idle', values: {} });
  }

  update(request: ((signal: AbortSignal) => Promise<{ values: RecordValues } | null>) | null) {
    this.generation++;
    clearTimeout(this.timer);
    this.abort?.abort();
    if (!request) {
      this.values = {};
      this.publish({ status: 'incomplete', values: {} });
      return;
    }
    const generation = this.generation;
    this.publish({ status: 'pending', values: this.values });
    this.timer = setTimeout(async () => {
      const abort = new AbortController();
      this.abort = abort;
      try {
        const result = await request(abort.signal);
        if (generation === this.generation && !abort.signal.aborted) {
          this.values = result?.values ?? {};
          this.publish({ status: result ? 'ready' : 'incomplete', values: this.values });
        }
      } catch (error) {
        if (generation === this.generation && !abort.signal.aborted) {
          this.values = {};
          this.publish({ status: 'error', values: {}, error });
        }
      }
    }, 80);
  }
}
