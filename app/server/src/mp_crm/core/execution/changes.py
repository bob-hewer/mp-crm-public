"""Coalesce persisted record changes, not public ACL-redacted response envelopes."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.json_codec import (
    RECORD_BYTES,
    RECORD_CHANGE_BYTES,
    canonical_json,
    record_json,
)
from mp_crm.records.field_catalogue import payload_field_values
from mp_crm.records.serialization import record_payload

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.execution.context import ExecutionContext
    from mp_crm.records.models import RecordResult
    from mp_crm.relations.models import RecordReference


# Explicit action entries retain their count guard. Record/edge expansion shares
# the byte budget instead of charging a single logical edit several times.
MAX_CHANGES = 1000
MAX_JOURNAL_BYTES = 8 * 1024 * 1024
MAX_SNAPSHOT_BYTES = RECORD_BYTES


@dataclass(frozen=True, slots=True)
class Change:
    event_type: str
    object_key: str
    record_id: UUID | None
    details_json: str = field(repr=False)
    context: ExecutionContext

    def journal_bytes(self) -> int:
        """Exact UTF-8 values retained for one audit entry, including identity."""
        return sum(
            len(value.encode("utf-8"))
            for value in (
                self.event_type,
                self.object_key,
                str(self.record_id) if self.record_id is not None else "",
                self.details_json,
                self.context.encoded(),
            )
        )


@dataclass(slots=True)
class RecordDelta:
    object_id: UUID
    before: str | None
    after: str
    context: ExecutionContext
    calculated: bool
    direct: bool
    journal_bytes: int = 0


class ChangeBuffer:
    def __init__(self) -> None:
        self._records: dict[tuple[str, UUID], RecordDelta] = {}
        self._actions: list[Change] = []
        self._edges: dict[
            tuple[UUID, str, UUID, str, UUID], tuple[bool, bool, Change]
        ] = {}
        self._journal_bytes = 0

    def _check(self) -> None:
        if len(self._actions) > MAX_CHANGES:
            raise JournalLimitError
        if self._journal_bytes > MAX_JOURNAL_BYTES:
            raise JournalLimitError

    def record(
        self,
        object_id: UUID,
        before: RecordResult | None,
        after: RecordResult,
        *,
        reason: str = "record",
    ) -> None:
        context = current_context()
        key = (after.object_key, after.id)
        encoded = record_json(record_payload(after), maximum_bytes=MAX_SNAPSHOT_BYTES)
        previous = self._records.get(key)
        if previous is None:
            self._records[key] = RecordDelta(
                object_id,
                None
                if before is None
                else record_json(
                    record_payload(before), maximum_bytes=MAX_SNAPSHOT_BYTES
                ),
                encoded,
                context,
                reason == "calculation",
                reason != "calculation",
            )
        else:
            if previous.context.effective_user_id != context.effective_user_id:
                raise JournalLimitError
            previous.after = encoded
            previous.calculated |= reason == "calculation"
            previous.direct |= reason != "calculation"
        delta = self._records[key]
        size = self._record_change(after.object_key, after.id, delta).journal_bytes()
        self._journal_bytes += size - delta.journal_bytes
        delta.journal_bytes = size
        self._check()

    def relation(
        self,
        relation_id: UUID,
        source: RecordReference,
        target: RecordReference,
        *,
        added: bool,
    ) -> None:
        key = (
            relation_id,
            source.object_key,
            source.record_id,
            target.object_key,
            target.record_id,
        )
        old = self._edges.get(key)
        context = current_context()
        if (
            old is not None
            and old[2].context.effective_user_id != context.effective_user_id
        ):
            raise JournalLimitError
        before = not added if old is None else old[0]
        change = Change(
            "relation.link" if added else "relation.unlink",
            source.object_key,
            source.record_id,
            canonical_json(
                {
                    "relationId": str(relation_id),
                    "targetKey": target.object_key,
                    "targetId": str(target.record_id),
                    "before": before,
                    "after": added,
                }
            ),
            context if old is None else old[2].context,
        )
        self._edges[key] = (
            before,
            added,
            change,
        )
        self._journal_bytes += change.journal_bytes() - (
            0 if old is None else old[2].journal_bytes()
        )
        self._check()

    def action(
        self,
        event_type: str,
        object_key: str,
        record_id: UUID | None,
        details: dict[str, object],
    ) -> None:
        change = Change(
            event_type,
            object_key,
            record_id,
            record_json(details)
            if event_type.startswith("record.")
            else canonical_json(details),
            current_context(),
        )
        self._actions.append(change)
        self._journal_bytes += change.journal_bytes()
        self._check()

    def entries(self) -> tuple[Change, ...]:
        result: list[Change] = []
        for (object_key, record_id), delta in self._records.items():
            if delta.before == delta.after:
                continue
            result.append(self._record_change(object_key, record_id, delta))
        result.extend(
            change for before, after, change in self._edges.values() if before != after
        )
        return tuple(result + self._actions)

    @staticmethod
    def _record_change(object_key: str, record_id: UUID, delta: RecordDelta) -> Change:
        before = None if delta.before is None else json.loads(delta.before)
        after = json.loads(delta.after)
        if before is None:
            action = "record.create"
        elif before["deletedAt"] is None and after["deletedAt"] is not None:
            action = "record.delete"
        elif before["deletedAt"] is not None and after["deletedAt"] is None:
            action = "record.restore"
        elif delta.calculated and not delta.direct:
            action = "record.calculate"
        else:
            action = "record.update"
        previous_values = {} if before is None else payload_field_values(before)
        current_values = payload_field_values(after)
        changed = sorted(
            key
            for key in previous_values.keys() | current_values.keys()
            if key not in previous_values
            or key not in current_values
            or previous_values[key] != current_values[key]
        )
        details = {
            "objectId": str(delta.object_id),
            "before": before,
            "after": after,
            "changedFields": changed,
            "calculated": delta.calculated,
        }
        return Change(
            action,
            object_key,
            record_id,
            record_json(details, maximum_bytes=RECORD_CHANGE_BYTES),
            delta.context,
        )
