"""Calculation services exposed to record commands without SQLAlchemy values."""

from collections.abc import Mapping, Sequence
from typing import Protocol
from uuid import UUID

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import Witness
from mp_crm.calculations.preview import CalculationPreview
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.selection import RecordSelection
from mp_crm.records.task_deadline import ScheduleOrigin
from mp_crm.records.task_dependency_graph import TaskScheduleSnapshot
from mp_crm.relations.models import RecordReference
from mp_crm.relations.replacements import RelationReplacement


class ICalculationRuntime(Protocol):
    async def lock(self) -> None: ...
    async def catalogue(self) -> CalculationCatalogue: ...
    async def pending(
        self, rows: Sequence[RecordResult]
    ) -> tuple[RecordResult, ...]: ...
    async def read(
        self,
        rows: Sequence[RecordResult],
        *,
        raw_definition: ObjectDefinition | None = None,
        outputs: frozenset[str] | None = None,
    ) -> tuple[RecordResult, ...]:
        """Only RecordReader may provide immediate, unprojected same-UoW roots."""
        ...

    async def preview(
        self,
        row: RecordResult,
        replacements: tuple[RelationReplacement, ...],
        related_drafts: tuple[RecordResult, ...] = (),
    ) -> CalculationPreview: ...
    async def task_schedule_snapshot(
        self, task: UUID, *, lock: bool
    ) -> TaskScheduleSnapshot: ...
    async def changed(  # noqa: PLR0913 - explicit mutation and initial-expression inputs.
        self,
        sources: frozenset[RecordReference],
        preserve: frozenset[RecordReference],
        *,
        changed_fields: Mapping[RecordReference, frozenset[str]] | None = None,
        schedule_origin: ScheduleOrigin | None = None,
        initial_empty_schedule: bool = False,
        new_record: RecordReference | None = None,
    ) -> None: ...
    async def witnesses(self, row: RecordResult, field: str) -> frozenset[Witness]: ...
    async def visible(
        self, reference: RecordReference, selection: RecordSelection
    ) -> bool: ...
