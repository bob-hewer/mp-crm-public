"""Journal byte accounting follows retained state rather than effect expansion."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from mp_crm.core.execution.changes import MAX_CHANGES, Change, ChangeBuffer
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference


def context() -> ExecutionContext:
    return ExecutionContext(
        None, None, uuid4(), origin="schema", suppress_automation=True
    )


def row() -> RecordResult:
    now = datetime.now(UTC)
    return RecordResult("Example", uuid4(), 1, now, now, None, {"name": "Before"})


def test_exact_utf8_identity_context_and_details_share_one_byte_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor = context()
    record = uuid4()
    details: dict[str, object] = {"message": "界é😀"}
    change = Change("example.action", "Example", record, canonical_json(details), actor)
    size = change.journal_bytes()
    assert size > len(change.details_json)
    monkeypatch.setattr("mp_crm.core.execution.changes.MAX_JOURNAL_BYTES", size)
    with execution_context(actor):
        buffer = ChangeBuffer()
        buffer.action(change.event_type, change.object_key, record, details)
        assert buffer.entries() == (change,)
        with pytest.raises(JournalLimitError):
            buffer.action("example.action", "Example", record, {})
    monkeypatch.setattr("mp_crm.core.execution.changes.MAX_JOURNAL_BYTES", size - 1)
    with execution_context(actor), pytest.raises(JournalLimitError):
        ChangeBuffer().action(change.event_type, change.object_key, record, details)


def test_record_coalescing_replaces_its_byte_charge_instead_of_accumulating(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    before, object_id, actor = row(), uuid4(), context()
    large = replace(before, version=2, values={"name": "界" * 1000})
    final = replace(before, version=3, values={"name": "After"})
    buffer = ChangeBuffer()
    action = Change("example.action", "Example", before.id, "{}", actor)
    with execution_context(actor):
        buffer.record(object_id, before, large)
        expected = ChangeBuffer()
        expected.record(object_id, before, final)
        limit = expected.entries()[0].journal_bytes() + action.journal_bytes()
        monkeypatch.setattr("mp_crm.core.execution.changes.MAX_JOURNAL_BYTES", limit)
        buffer.record(object_id, large, final)
        buffer.action("example.action", "Example", before.id, {})
        assert buffer.entries() == (*expected.entries(), action)
        with pytest.raises(JournalLimitError):
            buffer.action("example.action", "Example", before.id, {})


def test_tracked_edge_noop_stays_charged_and_repeated_toggles_do_not_drift(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor, relation = context(), uuid4()
    source, target = (
        RecordReference("Source", uuid4()),
        RecordReference("Target", uuid4()),
    )
    noop = Change(
        "relation.unlink",
        source.object_key,
        source.record_id,
        canonical_json(
            {
                "relationId": str(relation),
                "targetKey": target.object_key,
                "targetId": str(target.record_id),
                "before": False,
                "after": False,
            }
        ),
        actor,
    )
    action = Change("example.action", "Source", source.record_id, "{}", actor)
    monkeypatch.setattr(
        "mp_crm.core.execution.changes.MAX_JOURNAL_BYTES",
        noop.journal_bytes() + action.journal_bytes(),
    )
    with execution_context(actor):
        buffer = ChangeBuffer()
        for _ in range(20):
            buffer.relation(relation, source, target, added=True)
            buffer.relation(relation, source, target, added=False)
        assert buffer.entries() == ()
        buffer.action("example.action", "Source", source.record_id, {})
        with pytest.raises(JournalLimitError):
            buffer.action("example.action", "Source", source.record_id, {})


def test_record_noop_retained_snapshots_cannot_bypass_byte_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("mp_crm.core.execution.changes.MAX_JOURNAL_BYTES", 1)
    record = row()
    with execution_context(context()), pytest.raises(JournalLimitError):
        ChangeBuffer().record(uuid4(), record, record)


def test_explicit_actions_keep_their_separate_count_guard() -> None:
    with execution_context(context()):
        buffer = ChangeBuffer()
        for _ in range(MAX_CHANGES):
            buffer.action("example.action", "Example", None, {})
        assert len(buffer.entries()) == MAX_CHANGES
        with pytest.raises(JournalLimitError):
            buffer.action("example.action", "Example", None, {})
