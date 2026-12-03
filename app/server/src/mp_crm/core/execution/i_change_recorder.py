"""Transaction-bound change capture; SQLAlchemy objects never enter this contract."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from mp_crm.relations.models import RecordReference


class IChangeRecorder(Protocol):
    def record(
        self,
        object_id: UUID,
        before: RecordResult | None,
        after: RecordResult,
        *,
        reason: str = "record",
    ) -> None: ...
    def relation(
        self,
        relation_id: UUID,
        source: RecordReference,
        target: RecordReference,
        *,
        added: bool,
    ) -> None: ...
    def action(
        self,
        event_type: str,
        object_key: str,
        record_id: UUID | None,
        details: dict[str, object],
    ) -> None: ...
