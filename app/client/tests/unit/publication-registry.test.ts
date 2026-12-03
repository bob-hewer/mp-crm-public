import { describe, expect, it } from 'vitest';
import { DraftSession } from '@platform/configuration/application/draft-session';
import { JobSubmission } from '@core/http/job-submission';
import { FieldRegistry } from '@core/fields/registry';
import { TextHandler } from '@core/fields/handlers/text-handler';
import { bundle, field } from './fixtures';
describe('metadata publication and trusted extension points', () => {
  it('preserves the baseline across detached edits', () => {
    const draft = new DraftSession('base', bundle);
    const editable = draft.bundle;
    editable.entities[0]!.fields['extra'] = { type: 'integer' };
    expect(draft.dirty).toBe(false);
    draft.change(editable);
    expect(draft.dirty).toBe(true);
    expect(bundle.entities[0]?.fields['extra']).toBeUndefined();
  });
  it('forbids publishing without an exact validated plan', () => {
    const draft = new DraftSession('base', bundle);
    expect(() => draft.publication()).toThrow();
    draft.remember(
      { baseRevision: 'base', sourceDigest: 'digest', plan: {}, applied: false },
      draft.bundle,
    );
    expect(draft.publication().digest).toBe('digest');
    draft.change(draft.bundle);
    expect(() => draft.publication()).toThrow();
  });
  it('rejects an old asynchronous plan response', () => {
    const draft = new DraftSession('base', bundle);
    const old = draft.bundle;
    const next = draft.bundle;
    next.entities[0]!.fields['extra'] = { type: 'short_text' };
    draft.change(next);
    expect(() =>
      draft.remember(
        { baseRevision: 'base', sourceDigest: 'digest', plan: {}, applied: false },
        old,
      ),
    ).toThrow();
  });
  it('rejects server revisions from a different source generation', () => {
    const draft = new DraftSession('base', bundle);
    expect(() =>
      draft.remember(
        { baseRevision: 'other', sourceDigest: 'digest', plan: {}, applied: false },
        draft.bundle,
      ),
    ).toThrow();
  });
  it('registry resolves symbolic IDs only and derives computed result views', () => {
    const view = {};
    const handler = new TextHandler();
    const resource = { handler: 'text', edit: 'edit', read: 'read' };
    const registry = new FieldRegistry(
      { short_text: resource, unsupported: resource },
      new Map([['text', handler]]),
      new Map([
        ['edit', view],
        ['read', view],
      ]),
    );
    expect(
      registry.resolve(field('x', 'lookup', { computed: true, resultType: 'short_text' })).handler,
    ).toBe(handler);
    expect(registry.resolve(field('x', 'constructor')).handler).toBe(handler);
  });
  it('does not interpret an unregistered resource as a module path', () => {
    const registry = new FieldRegistry(
      { short_text: { handler: '/server/secrets', edit: 'x', read: 'y' } },
      new Map(),
      new Map(),
    );
    expect(() => registry.resolve(field())).toThrow();
  });
  it('job retry preserves idempotency while edited payload starts a different request', () => {
    const submission = new JobSubmission();
    const command = {
      objectKey: 'Task',
      recordId: 'id',
      expectedVersion: 2,
      values: { name: 'X' },
    };
    expect(submission.prepare(command).idempotencyKey).toBe(
      submission.prepare(command).idempotencyKey,
    );
    expect(submission.prepare({ ...command, expectedVersion: 3 }).idempotencyKey).not.toBe(
      submission.prepare(command).idempotencyKey,
    );
  });
});
