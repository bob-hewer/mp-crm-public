"""Pure execution contracts; database and HTTP acceptance are separate suites."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.execution.changes import ChangeBuffer
from mp_crm.core.execution.context import (
    ExecutionContext,
    actor_context,
    current_context,
    ensure_context,
    execution_context,
)
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.execution.models import HandlerKey, JobClaim, JobRecord, JobRequest
from mp_crm.core.execution.subscriptions import Subscription, SubscriptionRegistry
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from mp_crm.core.execution.i_job_handler import IJobHandler


EXPECTED_RECORD_VERSION = 2


def _context() -> ExecutionContext:
    actor = uuid4()
    return ExecutionContext(actor, actor, uuid4(), origin="api")


def _record() -> RecordResult:
    now = datetime.now(UTC)
    return RecordResult(
        "Example",
        uuid4(),
        1,
        now,
        now,
        None,
        {"name": "Before", "amount": Decimal("1.25")},
    )


def test_context_round_trip_and_anonymous_job_rejection() -> None:
    value = _context()
    assert ExecutionContext.decode(value.encoded()) == value
    with pytest.raises(ExecutionValidationError):
        ExecutionContext(None, None, uuid4()).validate(job=True)


@pytest.mark.parametrize(
    "change",
    [
        {"admin": True},
        {"version": True},
        {"origin": "arbitrary"},
        {"effectiveUserId": 123},
        {"depth": -1},
        {"depth": 9},
        {"suppressAutomation": "false"},
    ],
)
def test_persisted_context_rejects_unknown_authority_and_invalid_values(
    change: dict[str, object],
) -> None:
    encoded = canonical_json(_context().payload() | change)
    with pytest.raises(ExecutionValidationError):
        ExecutionContext.decode(encoded)


def test_context_cannot_switch_principal_and_is_reset_after_exception() -> None:
    original = _context()
    with execution_context(original):
        with pytest.raises(ExecutionValidationError), actor_context(uuid4()):
            raise AssertionError
        assert current_context() == original
    with pytest.raises(ExecutionValidationError):
        current_context()
    with ensure_context():
        assert current_context().effective_user_id is None


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(float("nan"), id="not-a-number"),
        pytest.param(float("inf"), id="infinity"),
        pytest.param({1: "non-string-key"}, id="nonstring-key"),
        pytest.param({"value": object()}, id="unsupported-value"),
        pytest.param("x" * 70_000, id="oversized-payload"),
    ],
)
def test_payloads_have_bounded_json_only_values(value: object) -> None:
    with pytest.raises(ExecutionValidationError):
        canonical_json(value)


def test_canonical_payload_preserves_zero_false_and_null() -> None:
    value = {"null": None, "zero": 0, "flag": False, "empty": ""}
    assert json_object(canonical_json(value)) == value
    assert canonical_json(value) == canonical_json(dict(reversed(tuple(value.items()))))


def test_payload_cycles_are_bounded_without_arbitrary_serializers() -> None:
    cycle: list[object] = []
    cycle.append(cycle)
    with pytest.raises(ExecutionValidationError):
        canonical_json(cycle)


def test_idempotency_ignores_request_trace_but_not_effective_authority_or_payload() -> (
    None
):
    ctx = _context()
    one = JobRequest(
        HandlerKey("records.update", 1), {"value": 0}, ctx, idempotency_key="retry"
    )
    two = replace(
        one, context=replace(ctx, correlation_id=uuid4(), causation_id=uuid4())
    )
    assert one.fingerprint_source() == two.fingerprint_source()
    assert (
        one.fingerprint_source()
        != replace(one, payload={"value": False}).fingerprint_source()
    )
    assert (
        one.fingerprint_source()
        != replace(
            one, context=replace(ctx, suppress_automation=True)
        ).fingerprint_source()
    )
    assert (
        one.fingerprint_source() != replace(one, namespace="event").fingerprint_source()
    )


def test_registry_is_exact_version_and_rejects_duplicates() -> None:
    class Handler:
        key = HandlerKey("example.run", 1)

        def validate(self, payload: dict[str, object]) -> dict[str, object]:
            return payload

        async def execute(
            self, context: ExecutionContext, payload: dict[str, object]
        ) -> None:
            del payload
            context.validate(job=True)

    handler: IJobHandler = Handler()
    registry = HandlerRegistry((handler,))
    assert registry.get(handler.key) is handler
    with pytest.raises(ExecutionValidationError):
        registry.get(HandlerKey("example.run", 2))
    with pytest.raises(ExecutionValidationError):
        HandlerRegistry((handler, handler))
    external = HandlerKey("external.delivery", 1)
    registry = HandlerRegistry((handler,), external=(external,))
    assert registry.keys() == (handler.key,)
    assert registry.supported_keys() == tuple(sorted((handler.key, external)))
    with pytest.raises(ExecutionValidationError):
        registry.get(external)
    with pytest.raises(ExecutionValidationError):
        HandlerRegistry((handler,), external=(handler.key,))
    with pytest.raises(ExecutionValidationError):
        HandlerRegistry(external=(external, external))
    with pytest.raises(ExecutionValidationError):
        HandlerRegistry(external=(HandlerKey("external.delivery", 0),))


def test_subscriptions_are_bounded_unique_and_match_explicit_events() -> None:
    item = Subscription(
        "on-change", 1, "record.update", HandlerKey("consume.record", 2), "Example"
    )
    registry = SubscriptionRegistry((item,))
    assert registry.matching("record.update", "Example") == (item,)
    assert registry.matching("record.create", "Example") == ()
    assert registry.matching("record.update", "Other") == ()
    with pytest.raises(ExecutionValidationError):
        SubscriptionRegistry((item, replace(item, version=2)))


def test_record_change_buffer_keeps_first_before_and_final_calculation_result() -> None:
    before = _record()
    intermediate = replace(before, version=2, values=before.values | {"name": "After"})
    after = replace(
        intermediate, values=intermediate.values | {"amount": Decimal("2.50")}
    )
    object_id = uuid4()
    buffer = ChangeBuffer()
    with execution_context(_context()):
        buffer.record(object_id, before, intermediate)
        buffer.record(object_id, intermediate, after, reason="calculation")
    entries = buffer.entries()
    assert len(entries) == 1
    entry = entries[0]
    assert entry.event_type == "record.update"
    details = json_object(entry.details_json)
    assert details["changedFields"] == ["amount", "name"]
    assert details["calculated"] is True
    assert cast("dict[str, object]", details["before"])["version"] == 1
    assert (
        cast("dict[str, object]", details["after"])["version"]
        == EXPECTED_RECORD_VERSION
    )


def test_noop_and_link_then_unlink_do_not_emit_phantom_events() -> None:
    row = _record()
    buffer = ChangeBuffer()
    with execution_context(_context()):
        buffer.record(uuid4(), row, row)
        relation, target = uuid4(), uuid4()
        buffer.relation(
            relation,
            RecordReference(row.object_key, row.id),
            RecordReference("Other", target),
            added=True,
        )
        buffer.relation(
            relation,
            RecordReference(row.object_key, row.id),
            RecordReference("Other", target),
            added=False,
        )
    assert buffer.entries() == ()


def test_calculation_only_and_create_are_distinguishable() -> None:
    before = _record()
    after = replace(before, version=2, values=before.values | {"amount": Decimal(5)})
    buffer = ChangeBuffer()
    with execution_context(_context()):
        buffer.record(uuid4(), before, after, reason="calculation")
    assert buffer.entries()[0].event_type == "record.calculate"
    created = ChangeBuffer()
    with execution_context(_context()):
        created.record(uuid4(), None, before)
        created.record(uuid4(), before, after, reason="calculation")
    assert created.entries()[0].event_type == "record.create"


def test_public_job_status_and_repr_do_not_expose_payload_or_lease_token() -> None:
    now = datetime.now(UTC)
    job = JobRecord(
        uuid4(),
        HandlerKey("records.update", 1),
        "running",
        2,
        1,
        3,
        15,
        now,
        now,
        None,
        None,
        _context(),
        '{"secret":"DO-NOT-EXPOSE"}',
    )
    claim = JobClaim(job, 1, uuid4(), now)
    public = canonical_json(job.public())
    assert "DO-NOT-EXPOSE" not in public
    assert "DO-NOT-EXPOSE" not in repr(job)
    assert str(claim.lease_token) not in repr(claim)
    assert "payload" not in public
    assert "lease" not in public
