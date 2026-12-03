"""Read-only overlay of one draft and its bidirectional relation replacements."""

from mp_crm.calculations.engine import MAX_RECORDS
from mp_crm.calculations.i_data_source import ICalculationDataSource
from mp_crm.calculations.paths import PathStep
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference
from mp_crm.relations.replacements import RelationReplacement


class DraftCalculationSource:
    def __init__(
        self,
        source: ICalculationDataSource,
        record: RecordResult,
        replacements: tuple[RelationReplacement, ...],
    ) -> None:
        self._source = source
        self._record = record
        self._root = RecordReference(record.object_key, record.id)
        self._replacements = replacements

    async def preserved_contact_value(
        self, reference: RecordReference, field_key: str, value: object
    ) -> bool:
        # The native receipt also compares the raw value. Draft changes cannot
        # acquire another record's or another field's migration exception.
        return await self._source.preserved_contact_value(reference, field_key, value)

    async def record(self, reference: RecordReference) -> RecordResult | None:
        return (
            self._record
            if reference == self._root
            else await self._source.record(reference)
        )

    async def records_by_reference(
        self, references: tuple[RecordReference, ...]
    ) -> dict[RecordReference, RecordResult | None]:
        references = tuple(dict.fromkeys(references))
        rows = await self._source.records_by_reference(
            tuple(reference for reference in references if reference != self._root)
        )
        return {
            reference: self._record if reference == self._root else rows[reference]
            for reference in references
        }

    async def related(
        self, reference: RecordReference, step: PathStep
    ) -> tuple[RecordReference, ...]:
        return (await self.related_many((reference,), step))[reference]

    async def related_many(
        self, references: tuple[RecordReference, ...], step: PathStep
    ) -> dict[RecordReference, tuple[RecordReference, ...]]:
        direct = any(
            change.endpoint.relation.id == step.relation.id
            and change.endpoint.reverse == step.reverse
            for change in self._replacements
        )
        stored = await self._source.related_many(
            tuple(
                reference
                for reference in references
                if not (direct and reference == self._root)
            ),
            step,
        )
        return {
            reference: rows
            if len(rows) > MAX_RECORDS
            else self._overlay(reference, step, rows)
            for reference in references
            for rows in (stored.get(reference, ()),)
        }

    def _overlay(
        self,
        reference: RecordReference,
        step: PathStep,
        stored: tuple[RecordReference, ...],
    ) -> tuple[RecordReference, ...]:
        for change in self._replacements:
            if change.endpoint.relation.id != step.relation.id:
                continue
            if reference == self._root and change.endpoint.reverse == step.reverse:
                return tuple(
                    item
                    for item in change.targets
                    if item.object_key == step.target_key
                )
        result = set(stored)
        for change in self._replacements:
            if (
                change.endpoint.relation.id == step.relation.id
                and change.endpoint.reverse == step.reverse
            ):
                opposite_many = (
                    step.relation.spec.source_many
                    if step.reverse
                    else step.relation.spec.target_many
                )
                if not opposite_many:
                    result.difference_update(change.targets)
            if (
                change.endpoint.relation.id == step.relation.id
                and change.endpoint.reverse != step.reverse
                and step.target_key == self._root.object_key
            ):
                result.discard(self._root)
                if reference in change.targets:
                    if not step.many:
                        result.clear()
                    result.add(self._root)
        return tuple(sorted(result))
