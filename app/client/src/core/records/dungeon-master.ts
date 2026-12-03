import {
  QueryObserver,
  type QueryClient,
  type QueryKey,
  type QueryObserverOptions,
} from '@tanstack/vue-query';

interface QueuedRead {
  queryKey: QueryKey;
  run(): Promise<void>;
}

/** New presentation providers join the same structural-then-data lifecycle. */
export interface DungeonMasterPresentation {
  key: string;
  prepareStructure?(manager: DungeonMaster): Promise<void>;
  prepareData(manager: DungeonMaster): Promise<void>;
}

/** Scheduling and observer lifetimes only. TanStack Query owns every server value. */
export class DungeonMaster {
  private stopped = false;
  private running = false;
  private queued: QueuedRead[] = [];
  private observers: (() => void)[] = [];
  private hashes = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly cache: QueryClient,
    private readonly foregroundBusy: () => boolean = () => false,
  ) {}

  owns(queryHash: string): boolean {
    return this.hashes.has(queryHash);
  }

  async preparePresentations(presentations: readonly DungeonMasterPresentation[]): Promise<void> {
    for (const presentation of presentations) {
      if (this.stopped) return;
      await presentation.prepareStructure?.(this);
    }
    for (const presentation of presentations) {
      if (this.stopped) return;
      await presentation.prepareData(this);
    }
  }

  /** A requested view can immediately claim its queued read, even between idle slices. */
  promote(wanted: (key: QueryKey) => boolean): void {
    const selected = this.queued.filter((task) => wanted(task.queryKey));
    this.queued = this.queued.filter((task) => !wanted(task.queryKey));
    for (const task of selected) void task.run();
  }

  private schedule(): void {
    if (this.stopped || this.running || this.timer !== undefined || !this.queued.length) return;
    // Yield a frame between reads and give active navigation/typing precedence.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (document.hidden || this.foregroundBusy()) {
        this.schedule();
        return;
      }
      const next = this.queued.shift();
      if (!next) return;
      this.running = true;
      void next.run().finally(() => {
        this.running = false;
        this.schedule();
      });
    }, 32);
  }

  /** Retain lightweight observers so prepared views receive normal live invalidation. */
  prepare<T, TKey extends QueryKey>(
    options: Pick<QueryObserverOptions<T, Error, T, T, TKey>, 'queryKey' | 'queryFn' | 'staleTime'>,
  ): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const queryFn = options.queryFn;
    if (typeof queryFn !== 'function') throw new Error('Preparation requires a Query reader');
    const observer = new QueryObserver<T, Error, T, T, TKey>(this.cache, {
      ...options,
      enabled: true,
      queryFn: async (context) => {
        const signal = context.signal;
        const value = await queryFn(context);
        signal.throwIfAborted();
        return value;
      },
    });
    let finish!: () => void;
    const prepared = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let unsubscribe: (() => void) | undefined;
    const stop = () => {
      unsubscribe?.();
      observer.destroy();
      finish();
    };
    this.observers.push(stop);
    const task: QueuedRead = {
      queryKey: options.queryKey,
      run: () => {
        this.hashes.add(observer.getCurrentQuery().queryHash);
        unsubscribe = observer.subscribe((result) => {
          if (!result.isFetching) finish();
        });
        if (!observer.getCurrentResult().isFetching) finish();
        return prepared;
      },
    };
    // Schedule the initial interest, never the shared Query's reader. A foreground
    // consumer may depend on that Query and must not wait for itself to become idle.
    if (!observer.getCurrentResult().isStale) void task.run();
    else {
      this.queued.push(task);
      this.schedule();
    }
    return prepared;
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const stop of this.observers.splice(0)) stop();
    this.hashes.clear();
    this.queued = [];
  }
}
