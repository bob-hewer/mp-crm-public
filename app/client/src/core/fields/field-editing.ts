import { translateUi } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { reactive, type InjectionKey } from 'vue';
import { z } from 'zod';
import type { QueryClient } from '@tanstack/vue-query';
import { recordSchema, type RecordEnvelope } from '@core/records/contracts';
import { cachedRecord, commitRecord } from '@core/records/record-cache';
import { sameValue } from '@core/records/value-equality';
import { CommandCancelledError } from '@core/http/errors';
import { recordsAffected, type RecordScopes } from '@core/query/record-scopes';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { cachedRelationValue } from '@core/relations/relation-values';
import { fieldAddressKey, type FieldHighlights, type FieldAddress } from './field-highlight';

// Legacy server responses and the revocation state use this stable message.
export const occupiedMessage = 'Поле занято другим пользователем';

class FieldOccupiedError extends LocalizedError {
  constructor() {
    super('fieldsAnotherUserIsEditingThisField');
    this.message = occupiedMessage;
  }
}
const presenceSchema = z.object({
  objectKey: z.string(),
  recordId: z.uuid(),
  fieldKey: z.string(),
  generation: z.number().int().nonnegative(),
  exclusive: z.string().nullable(),
  revoked: z.array(z.uuid()),
  value: z.unknown().optional(),
  editors: z.array(
    z.object({
      token: z.uuid(),
      actorId: z.uuid(),
      label: z.string(),
      ordinal: z.number(),
    }),
  ),
});
const snapshotSchema = presenceSchema
  .extend({ record: recordSchema.optional() })
  .refine((snapshot) => !snapshot.record || Object.hasOwn(snapshot, 'value'));
const referencedSnapshotSchema = presenceSchema.extend({
  recordIndex: z.number().int().nonnegative().optional(),
});
export type FieldSnapshot = z.infer<typeof snapshotSchema>;
export interface Participation {
  address: FieldAddress;
  token: string;
  registered: boolean;
  ready: Promise<void>;
  revoked: boolean;
  saving: boolean;
  cancelled?: boolean;
  remote?: { record: RecordEnvelope; label: string; value: unknown };
  error?: string;
}
interface Pending {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Owns ephemeral field presence; committed data stays in Query. */
export class FieldEditing {
  readonly states = reactive(new Map<string, FieldSnapshot>());
  readonly participants = reactive(new Map<string, Participation>());
  private watched = new Map<string, { address: FieldAddress; users: number }>();
  private watchQueue = new Map<string, { address: FieldAddress; action: 'watch' | 'unwatch' }>();
  private watchScheduled = false;
  private requests = new Map<string, Pending>();
  private receipts = new Map<string, number>();
  private departed = new Map<string, FieldSnapshot['editors'][number]>();
  private sender?: (value: string) => boolean;
  private online = false;
  private heartbeat?: ReturnType<typeof setInterval>;

  constructor(
    private readonly cache: QueryClient,
    readonly highlights: FieldHighlights,
  ) {}
  attach(sender: (value: string) => boolean): void {
    this.sender = sender;
  }
  connected(): void {
    this.online = true;
    for (const { address } of this.watched.values()) this.queueWatch('watch', address);
    for (const participant of this.participants.values()) {
      participant.token = crypto.randomUUID();
      participant.revoked = false;
      this.register(participant);
    }
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      void this.command('heartbeat').catch(() => {});
    }, 25000);
  }
  disconnected(): void {
    this.online = false;
    this.watchQueue.clear();
    clearInterval(this.heartbeat);
    for (const pending of this.requests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new LocalizedError('fieldsConnectionInterruptedWaitUntilReconnected'));
    }
    this.requests.clear();
    for (const participant of this.participants.values()) {
      participant.registered = false;
      participant.error = translateUi('fieldsConnectionInterruptedWaitUntilReconnected');
    }
  }
  clear(): void {
    this.disconnected();
    this.states.clear();
    this.receipts.clear();
    this.departed.clear();
    this.participants.clear();
    this.highlights.clear();
  }
  watch(address: FieldAddress): () => void {
    const key = fieldAddressKey(address);
    const row = this.watched.get(key);
    this.watched.set(key, { address, users: (row?.users ?? 0) + 1 });
    if (!row && this.online) this.queueWatch('watch', address);
    return () => {
      const row = this.watched.get(key);
      if (!row || --row.users > 0) return;
      this.watched.delete(key);
      this.states.delete(key);
      this.receipts.delete(key);
      this.departed.delete(key);
      if (this.online) this.queueWatch('unwatch', address);
    };
  }
  begin(address: FieldAddress): Participation {
    const key = fieldAddressKey(address);
    const existing = this.participants.get(key);
    if (existing) return existing;
    const participant = reactive<Participation>({
      address,
      token: crypto.randomUUID(),
      registered: false,
      revoked: false,
      saving: false,
      ready: Promise.resolve(),
    });
    this.participants.set(key, participant);
    this.register(participant);
    return participant;
  }
  private register(participant: Participation): void {
    participant.ready = this.command('begin', participant.address, participant.token)
      .then(() => {
        if (!participant.revoked) participant.registered = true;
        participant.error = undefined;
      })
      .catch((error: unknown) => {
        const occupied = error instanceof Error && error.message === occupiedMessage;
        participant.error = occupied ? occupiedMessage : publicErrorDescription(error);
        if (occupied) participant.revoked = true;
        throw error;
      });
    // Beginning never delays activation. Failure is shown at the field; saving awaits it.
    void participant.ready.catch(() => {});
  }
  async prepare(record: RecordEnvelope, fields: string[]): Promise<boolean> {
    const participants = fields
      .map((fieldKey) =>
        this.participants.get(
          fieldAddressKey({
            objectKey: record.objectKey,
            recordId: record.id,
            fieldKey,
          }),
        ),
      )
      .filter((row): row is Participation => Boolean(row));
    await Promise.all(participants.map((row) => row.ready));
    for (const row of participants) {
      if (row.revoked) throw new FieldOccupiedError();
      if (!row.registered || !this.online)
        throw new LocalizedError('fieldsWaitForTheConnectionBeforeSaving');
    }
    return fields.length > 0 && participants.length === fields.length;
  }
  headers(): Record<string, string> {
    const tokens = Object.fromEntries(
      [...this.participants.values()]
        .filter((row) => row.registered && !row.revoked)
        .map((row) => [fieldAddressKey(row.address), row.token]),
    );
    return Object.keys(tokens).length ? { 'X-Field-Editing': JSON.stringify(tokens) } : {};
  }
  saving(record: RecordEnvelope, fields: string[], saving: boolean): void {
    for (const fieldKey of fields) {
      const participant = this.participants.get(
        fieldAddressKey({ objectKey: record.objectKey, recordId: record.id, fieldKey }),
      );
      if (participant) participant.saving = saving;
    }
  }
  failed(record: RecordEnvelope, fields: string[], error: unknown): void {
    if (error instanceof CommandCancelledError) {
      for (const fieldKey of fields) {
        const participant = this.participants.get(
          fieldAddressKey({ objectKey: record.objectKey, recordId: record.id, fieldKey }),
        );
        if (participant) participant.cancelled = true;
      }
      return;
    }
    if (
      !(error instanceof FieldOccupiedError) &&
      (!(error instanceof Error) || error.message !== occupiedMessage)
    )
      return;
    for (const fieldKey of fields) {
      const participant = this.participants.get(
        fieldAddressKey({ objectKey: record.objectKey, recordId: record.id, fieldKey }),
      );
      if (participant) participant.revoked = true;
    }
  }
  committed(record: RecordEnvelope, fields: string[]): void {
    for (const fieldKey of fields) {
      const key = fieldAddressKey({ objectKey: record.objectKey, recordId: record.id, fieldKey });
      this.receipts.set(key, Math.max(this.receipts.get(key) ?? 0, record.version));
      const participant = this.participants.get(key);
      if (participant) participant.remote = undefined;
    }
  }
  end(participant: Participation): void {
    const key = fieldAddressKey(participant.address);
    if (this.participants.get(key) !== participant) return;
    this.participants.delete(key);
    if (this.online)
      void this.command('end', participant.address, participant.token).catch(() => {});
  }
  async priority(participant: Participation): Promise<void> {
    await participant.ready;
    await this.command('priority', participant.address, participant.token);
  }
  dismissRemote(participant: Participation): void {
    participant.remote = undefined;
  }
  receive(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const frame = value as Record<string, unknown>;
    const snapshots: FieldSnapshot[] = [];
    const records = Array.isArray(frame['fieldRecords'])
      ? frame['fieldRecords'].map((raw: unknown) => recordSchema.safeParse(raw))
      : undefined;
    if (Array.isArray(frame['fields']))
      for (const raw of frame['fields']) {
        const parsed = records
          ? referencedSnapshotSchema.safeParse(raw)
          : snapshotSchema.safeParse(raw);
        if (parsed.success) {
          const snapshot = parsed.data;
          if ('recordIndex' in snapshot && snapshot.recordIndex !== undefined) {
            const record = records?.[snapshot.recordIndex];
            if (
              !record?.success ||
              record.data.objectKey !== snapshot.objectKey ||
              record.data.id !== snapshot.recordId ||
              !Object.hasOwn(snapshot, 'value')
            )
              continue;
            snapshots.push({ ...snapshot, record: record.data });
          } else snapshots.push(snapshot);
        } else if (
          raw &&
          typeof raw === 'object' &&
          'unavailable' in raw &&
          raw.unavailable === true
        ) {
          const source = raw as Record<string, unknown>;
          const address = {
            objectKey: String(source['objectKey']),
            recordId: String(source['recordId']),
            fieldKey: String(source['fieldKey']),
          };
          const participant = this.participants.get(fieldAddressKey(address));
          if (participant) participant.revoked = true;
          this.states.delete(fieldAddressKey(address));
        }
      }
    // Capture each record once before any field in the frame commits its projection.
    // Otherwise the first field advances the table row and hides sibling changes.
    const baselines = new Map<string, RecordEnvelope | undefined>();
    for (const snapshot of snapshots) {
      if (!snapshot.record) continue;
      const key = `${snapshot.objectKey}:${snapshot.recordId}`;
      if (!baselines.has(key))
        baselines.set(key, cachedRecord(this.cache, snapshot.objectKey, snapshot.recordId));
    }
    const initial = ['field.ack', 'resync', 'metadata.changed'].includes(String(frame['type']));
    const relationBaselines = new Map<string, { value: unknown } | undefined>();
    for (const snapshot of snapshots) {
      if (!snapshot.record) continue;
      const key = fieldAddressKey(snapshot);
      const cached = baselines.get(`${snapshot.objectKey}:${snapshot.recordId}`);
      if (
        cached &&
        !Object.hasOwn(cached.values, snapshot.fieldKey) &&
        !this.states.get(key)?.record
      )
        relationBaselines.set(key, cachedRelationValue(this.cache, snapshot));
    }
    const committed = new Set<string>();
    const relations = z
      .record(z.string(), z.array(z.string()).nullable())
      .optional()
      .safeParse(frame['relations']).data;
    for (const snapshot of snapshots)
      this.apply(
        snapshot,
        initial,
        baselines.get(`${snapshot.objectKey}:${snapshot.recordId}`),
        relationBaselines.get(fieldAddressKey(snapshot)),
        frame['type'] === 'records.changed',
        relations,
        committed,
      );
    if (frame['type'] !== 'field.ack' || typeof frame['requestId'] !== 'string') return;
    const request = this.requests.get(frame['requestId']);
    if (!request) return;
    this.requests.delete(frame['requestId']);
    clearTimeout(request.timer);
    if (typeof frame['error'] === 'string')
      request.reject(
        frame['error'] === occupiedMessage ? new FieldOccupiedError() : new Error(frame['error']),
      );
    else request.resolve();
  }
  private apply(
    snapshot: FieldSnapshot,
    initial: boolean,
    cached: RecordEnvelope | undefined,
    relationBaseline: { value: unknown } | undefined,
    virtualUpdate = false,
    relations: RecordScopes | undefined,
    committed: Set<string>,
  ): void {
    const key = fieldAddressKey(snapshot);
    const before = this.states.get(key);
    if (before && snapshot.generation < before.generation) return;
    const participant = this.participants.get(key);
    const writer = before?.editors.find(
      (row) => !snapshot.editors.some((current) => current.token === row.token),
    );
    if (writer) this.departed.set(key, writer);
    const current = this.cache.getQueryData<RecordEnvelope>([
      'records',
      snapshot.objectKey,
      'one',
      snapshot.recordId,
    ]);
    const knownVersion = Math.max(
      cached?.version ?? 0,
      current?.version ?? 0,
      before?.record?.version ?? 0,
    );
    if (!snapshot.record || snapshot.record.version < knownVersion) {
      const { value: _value, record: _record, ...presence } = snapshot;
      this.states.set(key, { ...before, ...presence });
      this.revoke(participant, snapshot);
      return;
    }
    const queryValue =
      cached && Object.hasOwn(cached.values, snapshot.fieldKey)
        ? { value: cached.values[snapshot.fieldKey] }
        : relationBaseline;
    const fromCache = Boolean(
      cached && queryValue && (!before?.record || cached.version > before.record.version),
    );
    const baseline = fromCache ? queryValue?.value : before?.value;
    const previousVersion = fromCache ? cached?.version : before?.record?.version;
    const knownValue = Boolean(before?.record || (cached && queryValue));
    const changed =
      !initial &&
      knownValue &&
      previousVersion !== undefined &&
      (snapshot.record.version > previousVersion ||
        (virtualUpdate && snapshot.record.version === previousVersion)) &&
      !sameValue(baseline, snapshot.value);
    // Install the committed value before editor removal/revocation is observable.
    const identity = `${snapshot.objectKey}:${snapshot.recordId}`;
    if (
      !committed.has(identity) &&
      (changed || snapshot.record.version > Math.max(cached?.version ?? 0, current?.version ?? 0))
    ) {
      committed.add(identity);
      const scopes = { [snapshot.objectKey]: [snapshot.recordId] };
      // Revert the old read before publishing the live commit. Non-reverting
      // cancellation would report CancelledError after commitRecord succeeds.
      void this.cache.cancelQueries({
        queryKey: ['records'],
        predicate: (query) =>
          query.queryKey[2] === 'one' && recordsAffected(query.queryKey, scopes),
      });
      const metadata = this.cache.getQueryData<ObjectDescriptor>([
        'metadata',
        'object',
        snapshot.objectKey,
      ]);
      commitRecord(this.cache, snapshot.record, {
        relations,
        policyRevision: metadata?.policyRevision,
        modelRevision: metadata?.modelRevision,
        preserveUnavailable: Boolean(metadata && relations && !Object.keys(relations).length),
      });
    }
    if (changed) {
      this.highlights.show(snapshot);
      const changedBy = writer ?? this.departed.get(key);
      this.departed.delete(key);
      const ownCommit = snapshot.record.version <= (this.receipts.get(key) ?? 0);
      if (
        participant &&
        !participant.saving &&
        !ownCommit &&
        changedBy?.token !== participant.token
      )
        participant.remote = {
          record: snapshot.record,
          value: snapshot.value,
          label: changedBy?.label ?? translateUi('fieldsAnotherUser'),
        };
    }
    this.states.set(key, snapshot);
    this.revoke(participant, snapshot);
  }
  private revoke(participant: Participation | undefined, snapshot: FieldSnapshot): void {
    if (participant && snapshot.revoked.includes(participant.token)) {
      participant.revoked = true;
      participant.registered = false;
      participant.error = occupiedMessage;
    }
  }
  private queueWatch(action: 'watch' | 'unwatch', address: FieldAddress): void {
    const key = fieldAddressKey(address);
    const queued = this.watchQueue.get(key);
    if (queued && queued.action !== action) this.watchQueue.delete(key);
    else this.watchQueue.set(key, { action, address });
    if (this.watchScheduled) return;
    this.watchScheduled = true;
    void Promise.resolve().then(() => {
      this.watchScheduled = false;
      const pending = [...this.watchQueue.values()];
      this.watchQueue.clear();
      if (!this.online) return;
      for (const operation of ['watch', 'unwatch'] as const) {
        let batch: FieldAddress[] = [];
        const send = () => {
          if (batch.length)
            void this.command(operation, undefined, undefined, batch).catch(() => {});
          batch = [];
        };
        for (const row of pending.filter((row) => row.action === operation)) {
          const { objectKey, recordId, fieldKey } = row.address;
          const address = { objectKey, recordId, fieldKey };
          const candidate = [...batch, address];
          // Actual request UUIDs have the same fixed length as this budget marker.
          const size = JSON.stringify({
            type: `field.${operation}`,
            requestId: '0'.repeat(36),
            addresses: candidate,
          }).length;
          if (batch.length && (candidate.length > 50 || size > 8192)) send();
          batch.push(address);
        }
        send();
      }
    });
  }
  private command(
    action: string,
    address?: FieldAddress,
    token?: string,
    addresses?: FieldAddress[],
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      if (!this.online || !this.sender) {
        reject(new LocalizedError('fieldsWaitForTheConnectionBeforeSaving'));
        return;
      }
      const payload = JSON.stringify({
        type: `field.${action}`,
        requestId,
        ...(address ? { address } : {}),
        ...(addresses ? { addresses } : {}),
        ...(token ? { token } : {}),
      });
      if (payload.length > 8192) {
        reject(new LocalizedError('fieldsTheEditingCommandIsTooLarge'));
        return;
      }
      const timer = setTimeout(() => {
        this.requests.delete(requestId);
        reject(new LocalizedError('fieldsTheServerDidNotRespondTryAgain'));
      }, 10000);
      this.requests.set(requestId, { resolve, reject, timer });
      if (!this.sender(payload)) {
        clearTimeout(timer);
        this.requests.delete(requestId);
        reject(new LocalizedError('fieldsConnectionInterruptedWaitUntilReconnected'));
      }
    });
  }
}
export const fieldEditingPort: InjectionKey<FieldEditing> = Symbol('fieldEditing');
