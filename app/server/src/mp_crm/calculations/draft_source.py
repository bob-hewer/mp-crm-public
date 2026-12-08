"""Read-only overlay of draft rows and their bidirectional relation replacements."""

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
        related_drafts: tuple[RecordResult, ...] = (),
    ) -> None:
        self._source = source
        self._rows = {
            RecordReference(row.object_key, row.id): row
            for row in (record, *related_drafts)
        }
        self._new = frozenset(
            address
            for address, row in self._rows.items()
            if row.draft_record_id is not None
        )
        self._replacements = replacements

    async def preserved_contact_value(
        self, reference: RecordReference, field_key: str, value: object
    ) -> bool:
        # The native receipt also compares the raw value. Draft changes cannot
        # acquire another record's or another field's migration exception.
        return (
            reference not in self._new
            and await self._source.preserved_contact_value(reference, field_key, value)
        )

    async def record(self, reference: RecordReference) -> RecordResult | None:
        if reference in self._rows:
            return self._rows[reference]
        return await self._source.record(reference)

    async def records_by_reference(
        self, references: tuple[RecordReference, ...]
    ) -> dict[RecordReference, RecordResult | None]:
        references = tuple(dict.fromkeys(references))
        rows = await self._source.records_by_reference(
            tuple(reference for reference in references if reference not in self._rows)
        )
        return {
            reference: self._rows[reference]
            if reference in self._rows
            else rows[reference]
            for reference in references
        }

    async def related(
        self, reference: RecordReference, step: PathStep
    ) -> tuple[RecordReference, ...]:
        return (await self.related_many((reference,), step))[reference]

    async def related_many(
        self, references: tuple[RecordReference, ...], step: PathStep
    ) -> dict[RecordReference, tuple[RecordReference, ...]]:
        direct = {
            change.endpoint.anchor
            for change in self._replacements
            if change.endpoint.relation.id == step.relation.id
            and change.endpoint.reverse == step.reverse
        }
        stored = await self._source.related_many(
            tuple(
                reference
                for reference in references
                if reference not in direct and reference not in self._new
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
        result = set(stored)
        own = next(
            (
                change
                for change in self._replacements
                if change.endpoint.relation.id == step.relation.id
                and change.endpoint.reverse == step.reverse
                and change.endpoint.anchor == reference
            ),
            None,
        )
        if own is not None:
            result = {
                item for item in own.targets if item.object_key == step.target_key
            }
        for change in self._replacements:
            endpoint = change.endpoint
            if endpoint.relation.id != step.relation.id:
                continue
            if endpoint.reverse == step.reverse:
                if own is not None:
                    continue
                opposite_many = (
                    step.relation.spec.source_many
                    if step.reverse
                    else step.relation.spec.target_many
                )
                if not opposite_many:
                    result.difference_update(change.targets)
            elif step.target_key == endpoint.anchor.object_key:
                result.discard(endpoint.anchor)
                if reference in change.targets:
                    if not step.many:
                        result.clear()
                    result.add(endpoint.anchor)
        return tuple(sorted(result))
