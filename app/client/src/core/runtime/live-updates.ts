import {
  mergeRecordScopes,
  recordQueryObjects,
  type RecordScopes,
} from '@core/query/record-scopes';
import {
  presentationFilters,
  refreshPresentation,
  tableColoringObject,
} from '@core/query/presentation-invalidation';
import { refreshTableColors } from '@core/query/table-coloring-refresh';
import { recordColorsSchema, type RecordColorProjection } from '@core/records/contracts';
import type { QueryClient } from '@tanstack/vue-query';
import { captureRecordQueryDependencies, invalidateRecords } from '@core/query/invalidation';
import type { SessionCoordinator } from '@core/auth/session-coordinator';
import type { FieldEditing } from '@core/fields/field-editing';
import { parseCommitIds } from '@core/http/commit-receipts';
import type { ObjectDescriptor } from '@core/metadata/contracts';

interface LiveFrame {
  type: string;
  sequence: number;
  records?: RecordScopes;
  relations?: RecordScopes;
  reason?: string;
  commitIds?: readonly string[];
  preferenceVersion?: number;
  resources?: string[];
}
export interface LiveTraceEvent {
  at: number;
  event: string;
  reason?: string;
  sequence?: number;
  previousSequence?: number;
  namespaces?: readonly string[];
  count?: number;
  code?: number;
}
const liveQueryKeys = [
  'preferences',
  'records',
  'operations',
  'presentation',
  'metadata',
  'pipelines',
  'resources',
  'navigation',
  'configuration',
  'identity',
  'translations',
  'workflow-tasks',
  'workflow-runs',
  'workflow-history',
  'workflows',
  'workflow',
  'workflow-actions-catalogue',
  'record-actions',
];

function parseFrame(parsed: unknown): LiveFrame | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const source = parsed as Record<string, unknown>;
  if (typeof source['type'] !== 'string' || typeof source['sequence'] !== 'number')
    return undefined;
  const frame: LiveFrame = { type: source['type'], sequence: source['sequence'] };
  if (
    Array.isArray(source['resources']) &&
    source['resources'].every((item) => typeof item === 'string')
  )
    frame.resources = source['resources'];
  const commitIds = parseCommitIds(source['commitIds']);
  if (commitIds) frame.commitIds = commitIds;
  if (
    typeof source['preferenceVersion'] === 'number' &&
    Number.isSafeInteger(source['preferenceVersion']) &&
    source['preferenceVersion'] > 0
  )
    frame.preferenceVersion = source['preferenceVersion'];
  if (
    source['reason'] === 'listener-connected' ||
    source['reason'] === 'listener-reconnected' ||
    source['reason'] === 'queue-overflow'
  )
    frame.reason = source['reason'];
  for (const key of ['records', 'relations'] as const) {
    const scopes = source[key];
    if (
      scopes &&
      typeof scopes === 'object' &&
      !Array.isArray(scopes) &&
      Object.values(scopes).every(
        (ids) => ids === null || (Array.isArray(ids) && ids.every((id) => typeof id === 'string')),
      )
    )
      frame[key] = scopes as RecordScopes;
  }
  return frame;
}

/** Shares one authenticated socket for committed field projections and cache invalidation. */
export class LiveUpdates {
  private socket?: WebSocket;
  private retryTimer?: number;
  private stopped = true;
  private resyncPending = false;
  private lastSequence = 0;
  private refreshTimer?: number;
  private pending = new Set<string>();
  private presentationPaths = new Set<string>();
  private tableColorReads = new Map<
    string,
    {
      resolve: (rows: readonly RecordColorProjection[]) => void;
      timer: number;
    }
  >();
  private preferenceVersion?: number;
  private records: RecordScopes | undefined = {};
  private relations: RecordScopes | undefined = {};
  private commitIds?: readonly string[];
  private hasRecordNotice = false;
  private capturedRecords = new Set<string>();
  private refreshing = new Set<string>();
  private preserveRecordDisplay = true;
  private connectedSocket?: WebSocket;
  private hasConnected = false;
  private initialPreparation = false;
  private preparationExpired = false;
  private readyWaiters = new Set<() => void>();
  private coverageWaiters = new Set<() => void>();
  private stopInterests?: () => void;
  private interestTimer?: number;
  private sentInterests?: string;
  private activeDependencies = new Map<string, Set<string>>();
  private observedObjects = new Set<string>();
  private acknowledgedInterests?: string[] | null;

  private scheduleInterests(): void {
    if (this.interestTimer !== undefined) return;
    this.interestTimer = window.setTimeout(() => {
      this.interestTimer = undefined;
      if (!this.socket || this.connectedSocket !== this.socket) return;
      const objects = new Set<string>();
      let broad = false;
      const active = new Set<string>();
      for (const query of this.cache
        .getQueryCache()
        .findAll({ queryKey: ['records'], type: 'active' })) {
        active.add(query.queryHash);
        const wanted = recordQueryObjects(query.queryKey, query.state.data);
        if (wanted === undefined) {
          broad = true;
          continue;
        }
        // Invalidating decoration temporarily removes its dependency declaration.
        // Keep dependencies for this active Query lifecycle so a response cannot
        // unsubscribe/resubscribe itself and trigger an endless reconciliation.
        const retained = this.activeDependencies.get(query.queryHash) ?? new Set<string>();
        for (const object of wanted) retained.add(object);
        this.activeDependencies.set(query.queryHash, retained);
        for (const object of retained) objects.add(object);
      }
      for (const hash of this.activeDependencies.keys())
        if (!active.has(hash)) this.activeDependencies.delete(hash);
      // The initial socket already receives every object. Do not narrow to an
      // empty/partial set before the first view reveals its dependencies.
      const loadingFirstView =
        !this.observedObjects.size &&
        this.cache
          .getQueryCache()
          .findAll({ queryKey: ['records'], type: 'active' })
          .some((query) => query.state.data === undefined);
      if (!loadingFirstView)
        for (const object of objects) {
          if (this.observedObjects.size <= 128) this.observedObjects.add(object);
          const metadata = this.cache.getQueryData<ObjectDescriptor>([
            'metadata',
            'object',
            object,
          ]);
          for (const relation of metadata?.relations ?? [])
            for (const target of relation.relatedObjects)
              if (this.observedObjects.size <= 128) this.observedObjects.add(target);
        }
      // Retain visited objects until reconnect. Hidden cached views then become
      // stale only on real changes, without a subscribe/refetch flash on return.
      const wanted =
        broad || loadingFirstView || !this.observedObjects.size || this.observedObjects.size > 128
          ? null
          : [...this.observedObjects].sort();
      const signature = JSON.stringify(wanted);
      if (signature === this.sentInterests) return;
      this.sentInterests = signature;
      this.socket.send(JSON.stringify({ type: 'records.subscribe', objects: wanted }));
    }, 50);
  }

  private acknowledgeInterests(objects: unknown): void {
    if (
      objects !== null &&
      (!Array.isArray(objects) || !objects.every((item) => typeof item === 'string'))
    )
      return;
    const wanted = objects as string[] | null;
    const previous = this.acknowledgedInterests;
    this.acknowledgedInterests = wanted;
    for (const check of this.coverageWaiters) check();
    // A newly active cached view may have missed commits while unsubscribed.
    // Initial/reconnected sockets started with all objects, so need no extra read.
    if (previous === undefined || previous === null) return;
    if (wanted === null) {
      void invalidateRecords(this.cache);
      return;
    }
    const added = wanted.filter((key) => !previous.includes(key));
    if (added.length)
      void invalidateRecords(this.cache, Object.fromEntries(added.map((key) => [key, null])), {});
  }
  private readonly visible = () => {
    if (!document.hidden) this.flush();
  };
  private readonly online = () => {
    if (!this.socket && !this.stopped) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.connect();
    }
  };

  constructor(
    private readonly cache: QueryClient,
    private readonly session: Pick<SessionCoordinator, 'current' | 'expire'> &
      Partial<Pick<SessionCoordinator, 'refresh'>>,
    private readonly editing?: FieldEditing,
    private readonly trace?: (event: LiveTraceEvent) => void,
    private readonly revalidateDrafts?: (scopes?: RecordScopes) => Promise<void>,
  ) {
    editing?.attach((value) => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
      this.socket.send(value);
      return true;
    });
  }

  private readTableColors(objectKey: string, ids: readonly string[]) {
    const socket = this.socket;
    if (!socket || this.connectedSocket !== socket || socket.readyState !== WebSocket.OPEN)
      return Promise.resolve([]);
    const requestId = crypto.randomUUID();
    return new Promise<readonly RecordColorProjection[]>((resolve) => {
      const timer = window.setTimeout(() => this.finishColorRead(requestId, []), 10_000);
      this.tableColorReads.set(requestId, { resolve, timer });
      try {
        socket.send(JSON.stringify({ type: 'table-colors.read', requestId, objectKey, ids }));
      } catch {
        this.finishColorRead(requestId, []);
      }
    });
  }

  private finishColorRead(requestId: string, rows: readonly RecordColorProjection[]) {
    const pending = this.tableColorReads.get(requestId);
    if (!pending) return;
    this.tableColorReads.delete(requestId);
    window.clearTimeout(pending.timer);
    pending.resolve(rows);
  }

  private clearColorReads() {
    for (const id of this.tableColorReads.keys()) this.finishColorRead(id, []);
  }

  private note(event: string, details: Omit<LiveTraceEvent, 'at' | 'event'> = {}): void {
    this.trace?.({ at: Date.now(), event, ...details });
  }

  sync(): void {
    if (this.session.current()?.authenticated === true) this.start();
    else this.stop();
  }

  /** Initial route reads start after subscription, with a bounded offline fallback. */
  prepare(timeout = 350): Promise<void> {
    this.note('prepare');
    if (this.session.current()?.authenticated !== true) return Promise.resolve();
    if (this.connectedSocket && this.connectedSocket === this.socket) return Promise.resolve();
    if (!this.hasConnected) this.initialPreparation = true;
    this.start();
    return new Promise((resolve) => {
      const finish = () => {
        window.clearTimeout(timer);
        this.readyWaiters.delete(finish);
        resolve();
      };
      const timer = window.setTimeout(() => {
        this.note('prepare-expired');
        if (!this.hasConnected) this.preparationExpired = true;
        finish();
      }, timeout);
      this.readyWaiters.add(finish);
    });
  }

  /** Establish object coverage before a new route mounts its first data owner. */
  async prepareObject(objectKey?: string, timeout = 350): Promise<void> {
    await this.prepare(timeout);
    if (!objectKey || this.stopped || !this.connectedSocket) return;
    const covered = () =>
      this.acknowledgedInterests == null || this.acknowledgedInterests.includes(objectKey);
    if (covered()) return;
    this.observedObjects.add(objectKey);
    this.scheduleInterests();
    await new Promise<void>((resolve) => {
      const finish = () => {
        window.clearTimeout(timer);
        this.coverageWaiters.delete(check);
        resolve();
      };
      const check = () => {
        if (this.stopped || covered()) finish();
      };
      const timer = window.setTimeout(finish, timeout);
      this.coverageWaiters.add(check);
    });
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    document.addEventListener('visibilitychange', this.visible);
    window.addEventListener('online', this.online);
    this.stopInterests = this.cache.getQueryCache().subscribe(() => this.scheduleInterests());
    this.connect();
  }

  stop(): void {
    this.editing?.clear();
    this.stopped = true;
    this.stopInterests?.();
    this.stopInterests = undefined;
    this.activeDependencies.clear();
    this.observedObjects.clear();
    window.clearTimeout(this.interestTimer);
    this.interestTimer = undefined;
    this.sentInterests = undefined;
    this.acknowledgedInterests = undefined;
    document.removeEventListener('visibilitychange', this.visible);
    window.removeEventListener('online', this.online);
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.pending.clear();
    this.presentationPaths.clear();
    this.clearColorReads();
    this.refreshing = new Set();
    this.preserveRecordDisplay = true;
    this.preferenceVersion = undefined;
    this.records = {};
    this.relations = {};
    this.commitIds = undefined;
    this.hasRecordNotice = false;
    this.capturedRecords.clear();
    this.resyncPending = false;
    this.connectedSocket = undefined;
    this.hasConnected = false;
    this.initialPreparation = false;
    this.preparationExpired = false;
    for (const finish of this.readyWaiters) finish();
    for (const check of this.coverageWaiters) check();
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    const endpoint = new URL('/api/live', window.location.href);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    endpoint.searchParams.set('fieldRecords', '1');
    const socket = new WebSocket(endpoint);
    this.socket = socket;

    socket.onmessage = (event) => {
      if (this.stopped || this.socket !== socket) return;
      let payload: unknown;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (
        payload &&
        typeof payload === 'object' &&
        'type' in payload &&
        payload.type === 'records.subscribed'
      ) {
        this.acknowledgeInterests('objects' in payload ? payload.objects : undefined);
        return;
      }
      if (
        payload &&
        typeof payload === 'object' &&
        'type' in payload &&
        payload.type === 'field.ack'
      ) {
        this.editing?.receive(payload);
        return;
      }
      if (
        payload &&
        typeof payload === 'object' &&
        'type' in payload &&
        (payload.type === 'table-colors.result' || payload.type === 'table-colors.error')
      ) {
        if ('requestId' in payload && typeof payload.requestId === 'string') {
          const parsed =
            payload.type === 'table-colors.result'
              ? recordColorsSchema.safeParse(payload)
              : undefined;
          this.finishColorRead(payload.requestId, parsed?.success ? parsed.data.items : []);
        }
        return;
      }
      const message = parseFrame(payload);
      if (!message) return;
      this.note('frame', {
        reason: message.reason ?? message.type,
        sequence: message.sequence,
        previousSequence: this.lastSequence,
      });
      if (message.type === 'connected') {
        this.editing?.connected();
        this.connectedSocket = socket;
        this.sentInterests = undefined;
        this.acknowledgedInterests = undefined;
        this.observedObjects.clear();
        this.scheduleInterests();
        if (!this.hasConnected && this.initialPreparation && !this.preparationExpired)
          void this.reconcileInitialReads(socket);
        else
          this.invalidateAll(
            this.hasConnected
              ? 'socket-reconnected'
              : this.preparationExpired
                ? 'initial-preparation-expired'
                : 'initial-unprepared',
          );
        this.hasConnected = true;
        this.lastSequence = message.sequence;
        for (const finish of this.readyWaiters) finish();
        return;
      }
      if (message.sequence <= this.lastSequence) return;
      if (message.sequence > this.lastSequence + 1) this.invalidateAll('sequence-gap');
      this.lastSequence = message.sequence;
      if (message.type === 'records.changed' && message.records)
        for (const hash of captureRecordQueryDependencies(this.cache, message.records))
          this.capturedRecords.add(hash);
      this.editing?.receive(payload);

      switch (message.type) {
        case 'records.changed':
          void this.revalidateDrafts?.(message.records);
          if (!this.hasRecordNotice) this.commitIds = message.commitIds;
          else if (this.commitIds?.[0] !== message.commitIds?.[0]) this.commitIds = undefined;
          this.hasRecordNotice = true;
          this.records =
            this.records === undefined || message.records === undefined
              ? undefined
              : mergeRecordScopes(this.records, message.records);
          this.relations =
            this.relations === undefined || message.relations === undefined
              ? undefined
              : mergeRecordScopes(this.relations, message.relations);
          this.schedule('records');
          break;
        case 'preferences.changed':
          this.preferenceVersion = this.pending.has('preferences')
            ? this.preferenceVersion !== undefined && message.preferenceVersion !== undefined
              ? Math.max(this.preferenceVersion, message.preferenceVersion)
              : undefined
            : message.preferenceVersion;
          this.schedule('preferences');
          break;
        case 'operations.changed':
          this.schedule('operations');
          break;
        case 'workflows.changed':
          this.schedule(
            'workflow-tasks',
            'workflow-runs',
            'workflow-history',
            'workflows',
            'workflow',
            'workflow-actions-catalogue',
            'record-actions',
          );
          break;
        case 'navigation.changed':
          this.schedule('navigation', 'resources');
          break;
        case 'presentation.changed':
          if (!message.resources || !presentationFilters(message.resources)) {
            this.invalidateAll('invalid-presentation-resources');
            break;
          }
          for (const path of message.resources) this.presentationPaths.add(path);
          if (message.resources.length) this.schedule('presentation-resources');
          break;
        case 'metadata.changed':
          void this.session.refresh?.().catch(() => undefined);
          void this.revalidateDrafts?.();
          this.preserveRecordDisplay = false;
          this.commitIds = undefined;
          this.hasRecordNotice = true;
          this.records = undefined;
          this.relations = undefined;
          this.schedule(
            'metadata',
            'pipelines',
            'resources',
            'presentation',
            'configuration',
            'identity',
            'records',
            'translations',
            'record-actions',
          );
          break;
        case 'resync':
          this.invalidateAll(message.reason ?? 'server-resync');
          break;
      }
    };

    socket.onclose = (event) => {
      this.note('socket-close', {
        code: event.code,
        reason: event.code === 1008 ? 'authorization' : 'transport-close',
      });
      if (this.socket !== socket) return;
      if (this.connectedSocket === socket) this.connectedSocket = undefined;
      this.clearColorReads();
      this.editing?.disconnected();
      if (this.socket === socket) this.socket = undefined;
      if (this.stopped) return;
      if (event.code === 1008) {
        this.session.expire();
        this.stop();
        return;
      }
      this.retryTimer = window.setTimeout(() => {
        this.retryTimer = undefined;
        this.connect();
      }, 5000);
    };
  }

  private schedule(...keys: string[]): void {
    for (const key of keys) this.pending.add(key);
    // A bounded window absorbs bursts without postponing updates indefinitely.
    if ((!document.hidden || this.settingsPending()) && this.refreshTimer === undefined)
      this.refreshTimer = window.setTimeout(() => this.flush(), 100);
  }

  private settingsPending(): boolean {
    return this.pending.has('preferences') || this.pending.has('metadata');
  }

  private flush(): void {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    if (this.stopped || (document.hidden && !this.settingsPending())) return;
    const keys = [...this.pending].filter((key) => key === 'records' || !this.refreshing.has(key));
    if (!keys.length) return;
    this.note('refresh-start', {
      namespaces: keys,
      reason: this.resyncPending ? 'resync' : 'scoped',
    });
    for (const key of keys) this.pending.delete(key);
    const resync = this.resyncPending;
    const preferenceVersion = this.preferenceVersion;
    if (keys.includes('preferences')) this.preferenceVersion = undefined;
    this.resyncPending = false;
    const records = this.records;
    const relations = this.relations;
    const capturedRecords = this.capturedRecords;
    const commitIds = this.commitIds;
    const preserveRelationDisplay = this.preserveRecordDisplay;
    if (keys.includes('records')) {
      this.commitIds = undefined;
      this.hasRecordNotice = false;
      this.capturedRecords = new Set();
      this.records = {};
      this.relations = {};
      this.preserveRecordDisplay = true;
    }
    const refreshing = this.refreshing;
    for (const key of keys) {
      if (key !== 'records') refreshing.add(key);
      void (async () => {
        if (key === 'presentation-resources') {
          const paths = [...this.presentationPaths];
          this.presentationPaths.clear();
          const layoutPaths = paths.filter((path) => !tableColoringObject(path));
          const filters = presentationFilters(layoutPaths);
          const colorObjects = paths.flatMap((path) => tableColoringObject(path) ?? []);
          const isCurrent = () => !this.stopped && refreshing === this.refreshing;
          const colors = Promise.allSettled(
            colorObjects.map((object) =>
              refreshTableColors(
                this.cache,
                object,
                (key, ids) => this.readTableColors(key, ids),
                isCurrent,
              ),
            ),
          );
          if (layoutPaths.length && filters) {
            filters.push({ queryKey: ['configuration', 'export'] });
            await refreshPresentation(this.cache, filters);
          } else if (colorObjects.length) {
            await this.cache.invalidateQueries({
              queryKey: ['configuration', 'export'],
              refetchType: 'none',
            });
          }
          if (colorObjects.length)
            await this.cache.invalidateQueries({
              queryKey: ['configuration', 'table-coloring'],
              predicate: ({ queryKey }) => colorObjects.includes(String(queryKey[2])),
              refetchType: 'none',
            });
          await colors;
          return;
        }
        // Cancel HTTP reads begun before subscription: invalidation alone can reuse
        // their initial in-flight response and leave a missed event permanently stale.
        if (key !== 'records' || resync) await this.cache.cancelQueries({ queryKey: [key] });
        if (this.stopped || refreshing !== this.refreshing) return;
        const reads: Promise<unknown>[] = [];
        if (key === 'records') {
          if (records === undefined || Object.keys(records).length)
            reads.push(
              invalidateRecords(
                this.cache,
                records,
                relations,
                capturedRecords,
                commitIds,
                undefined,
                { preserveRelationDisplay },
              ),
            );
        } else {
          if (
            key === 'preferences' &&
            !resync &&
            preferenceVersion !== undefined &&
            (this.cache.getQueryData<{ version: number }>(['preferences'])?.version ?? -1) >=
              preferenceVersion
          )
            return;
          reads.push(this.cache.invalidateQueries({ queryKey: [key] }, { cancelRefetch: false }));
        }
        await Promise.all(reads);
      })().finally(() => {
        this.note('refresh-end', { count: this.pending.size });
        refreshing.delete(key);
        if (!this.stopped && refreshing === this.refreshing && this.pending.has(key))
          this.schedule();
      });
    }
  }

  private invalidateAll(reason: string): void {
    void this.session.refresh?.().catch(() => undefined);
    void this.revalidateDrafts?.();
    this.note('reconcile', { reason });
    this.resyncPending = true;
    this.commitIds = undefined;
    this.hasRecordNotice = true;
    this.records = undefined;
    this.relations = undefined;
    this.schedule(...liveQueryKeys);
  }

  private async reconcileInitialReads(socket: WebSocket): Promise<void> {
    // App-level labels/preferences can begin before the route guard finishes.
    // Snapshot Query identities before releasing protected route rendering.
    const reads = new Set(
      this.cache
        .getQueryCache()
        .getAll()
        .filter(
          (query) =>
            liveQueryKeys.includes(String(query.queryKey[0])) &&
            query.meta?.['initialLivePrepared'] !== true &&
            (query.state.data !== undefined || query.state.fetchStatus === 'fetching'),
        )
        .map((query) => query.queryHash),
    );
    if (!reads.size) return;
    const predicate = (query: { queryHash: string }) => reads.has(query.queryHash);
    await this.cache.cancelQueries({ predicate });
    if (this.stopped || this.connectedSocket !== socket) return;
    await this.cache.invalidateQueries({ predicate }, { cancelRefetch: false });
  }
}
