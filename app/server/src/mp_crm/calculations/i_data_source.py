"""Read-only data port used by the calculation interpreter."""

from typing import Protocol

from mp_crm.calculations.paths import PathStep
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference


class ICalculationDataSource(Protocol):
    async def preserved_contact_value(
        self, reference: RecordReference, field_key: str, value: object
    ) -> bool:
        """True only for this exact unresolved value recorded by deployment."""
        ...

    async def record(self, reference: RecordReference) -> RecordResult | None: ...
    async def records_by_reference(
        self, references: tuple[RecordReference, ...]
    ) -> dict[RecordReference, RecordResult | None]:
        """Complete raw rows for every address, including missing rows as None."""
        ...

    async def related(
        self, reference: RecordReference, step: PathStep
    ) -> tuple[RecordReference, ...]: ...

    async def related_many(
        self, references: tuple[RecordReference, ...], step: PathStep
    ) -> dict[RecordReference, tuple[RecordReference, ...]]: ...
