import { describe, expect, it } from 'vitest';
import {
  applyRelationDelta,
  inverseRelationDelta,
  relationDelta,
} from '@core/relations/relation-delta';

const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const unseen = '00000000-0000-4000-8000-000000000003';

describe('explicit relation edits', () => {
  it('describes only explicit changes and keeps newly visible links when applied', () => {
    const delta = relationDelta([first], [second]);
    expect(delta).toEqual({ add: [second], remove: [first] });
    expect(applyRelationDelta([first, unseen], delta)).toEqual([unseen, second]);
    expect(applyRelationDelta([unseen, second], inverseRelationDelta(delta))).toEqual([
      unseen,
      first,
    ]);
  });
  it('keeps object identity for inverse polymorphic collections', () => {
    const a = { objectKey: 'First', recordId: first };
    const b = { objectKey: 'Second', recordId: first };
    expect(relationDelta([a], [a, b])).toEqual({ add: [b], remove: [] });
    expect(applyRelationDelta([a], { add: [a, b], remove: [] })).toEqual([a, b]);
  });
  it('leaves a complete no-op empty and rejects malformed identities', () => {
    expect(relationDelta([first, second], [second, first])).toEqual({ add: [], remove: [] });
    expect(relationDelta(undefined, [first])).toBeUndefined();
    expect(relationDelta(['invalid'], [first])).toBeUndefined();
    expect(inverseRelationDelta({ add: [], remove: [], extra: true })).toBeUndefined();
  });
});
