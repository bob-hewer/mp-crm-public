"""Raw bounded reads on the existing transaction, never public ACL-filtered inputs."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import Uuid, column, select, true, values
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.calculations.engine import MAX_RECORDS
from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.orm.contact_field_upgrade import contact_issues, value_hash
from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.records.models import RecordResult
from mp_crm.records.storage import identity_table, record_table
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from sqlalchemy import Table
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.calculations.interpreter import Budget
    from mp_crm.calculations.paths import PathStep
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.registry import Registry
    from mp_crm.records.selection import RecordSelection


class CalculationDataSource:
    def __init__(
        self,
        executor: AsyncSession | AsyncConnection,
        catalogue: CalculationCatalogue,
        *,
        registry: Registry | None = None,
    ) -> None:
        if registry is not None and not isinstance(executor, AsyncSession):
            message = "Applied calculation descriptors require an AsyncSession"
            raise TypeError(message)
        self.executor = executor
        self.catalogue = catalogue
        self._registry = registry
        self._tables = QueryTables()

    async def preserved_contact_value(
        self, reference: RecordReference, field_key: str, value: object
    ) -> bool:
        definition = self.catalogue.objects[reference.object_key]
        return bool(
            await self.executor.scalar(
                select(contact_issues.c.id).where(
                    contact_issues.c.object_id == definition.id,
                    contact_issues.c.record_id == reference.record_id,
                    contact_issues.c.field_id == definition.field(field_key).id,
                    contact_issues.c.value_hash == value_hash(value),
                    contact_issues.c.resolved.is_(False),
                )
            )
        )

    async def table(self, definition: ObjectDefinition) -> Table:
        """Reuse the applied runtime owner; publication keeps its fresh catalogue."""
        if self._registry is not None and isinstance(self.executor, AsyncSession):
            return await self._registry.table(self.executor, definition)
        return record_table(definition)

    async def query_tables(self) -> QueryTables:
        if self._registry is not None and isinstance(self.executor, AsyncSession):
            await self._registry.catalogue(self.executor)
            return self._registry.query_tables(self.executor)
        return self._tables

    async def record(self, reference: RecordReference) -> RecordResult | None:
        return (await self.records_by_reference((reference,)))[reference]

    async def records_by_reference(
        self, references: tuple[RecordReference, ...]
    ) -> dict[RecordReference, RecordResult | None]:
        result: dict[RecordReference, RecordResult | None] = dict.fromkeys(references)
        if len(result) > MAX_RECORDS:
            error_message = "Calculation exceeds 1000 related records"
            raise CalculationLimitError(error_message)
        groups: dict[str, list[RecordReference]] = {}
        for reference in result:
            groups.setdefault(reference.object_key, []).append(reference)
        for object_key, group in groups.items():
            definition = self.catalogue.objects[object_key]
            table = await self.table(definition)
            rows = (
                await self.executor.execute(
                    select(identity_table, table)
                    .join(table, table.c.record_id == identity_table.c.id)
                    .where(
                        identity_table.c.object_id == definition.id,
                        identity_table.c.id.in_(item.record_id for item in group),
                    )
                )
            ).mappings()
            for row in rows:
                reference = RecordReference(object_key, row["id"])
                result[reference] = RecordResult(
                    definition.key,
                    row["id"],
                    row["version"],
                    row["created_at"],
                    row["updated_at"],
                    row["deleted_at"],
                    {
                        field.key: row[field.key]
                        for field in definition.fields
                        if not field.archived
                        and field.type not in {"relation", "relation_many"}
                    },
                    created_by=row["created_by_user_id"],
                    updated_by=row["updated_by_user_id"],
                )
        return result

    async def related(
        self, reference: RecordReference, step: PathStep
    ) -> tuple[RecordReference, ...]:
        rows = (await self.related_many((reference,), step))[reference]
        if len(rows) > MAX_RECORDS:
            error_message = "Calculation collection exceeds 1000 records"
            raise CalculationLimitError(error_message)
        return rows

    async def related_many(
        self,
        references: tuple[RecordReference, ...],
        step: PathStep,
        *,
        include_archived: bool = False,
    ) -> dict[RecordReference, tuple[RecordReference, ...]]:
        references = tuple(dict.fromkeys(references))
        if not references:
            return {}
        table = (await self.query_tables()).relation(step.relation)
        selected = table.c.source_id if step.reverse else table.c.target_id
        anchor = table.c.target_id if step.reverse else table.c.source_id
        target = self.catalogue.objects[step.target_key]
        # Filter archive state, but never user ACL; ACL checks the full witness set
        # later.
        anchors = values(column("anchor", Uuid()), name="anchors").data(
            [(reference.record_id,) for reference in references]
        )
        typed_target = (
            table.c.target_object_id
            == self.catalogue.objects[
                step.object_key if step.reverse else step.target_key
            ].id
            if "target_object_id" in table.c
            else true()
        )
        bounded = (
            select(
                selected.label("target"),
            )
            .join(identity_table, selected == identity_table.c.id)
            .where(
                anchor == anchors.c.anchor,
                identity_table.c.object_id == target.id,
                typed_target,
                true() if include_archived else identity_table.c.deleted_at.is_(None),
            )
            .order_by(selected)
            .limit(MAX_RECORDS + 1)
            .lateral("bounded_targets")
        )
        statement = (
            select(anchors.c.anchor, bounded.c.target)
            .select_from(anchors.join(bounded, true()))
            .order_by(anchors.c.anchor, bounded.c.target)
        )
        groups: dict[RecordReference, list[RecordReference]] = {
            reference: [] for reference in references
        }
        for row in (await self.executor.execute(statement)).mappings():
            groups[RecordReference(step.object_key, row["anchor"])].append(
                RecordReference(step.target_key, row["target"])
            )
        # Return the sentinel too: the engine enforces each collection limit in
        # logical traversal order, after spending that anchor's budget.
        return {reference: tuple(rows) for reference, rows in groups.items()}

    async def records(self, object_key: str) -> tuple[RecordReference, ...]:
        definition = self.catalogue.objects[object_key]
        ids = tuple(
            (
                await self.executor.execute(
                    select(identity_table.c.id)
                    .where(identity_table.c.object_id == definition.id)
                    .order_by(identity_table.c.id)
                    .limit(MAX_RECORDS + 1)
                )
            ).scalars()
        )
        if len(ids) > MAX_RECORDS:
            error_message = "Synchronous rebuild exceeds 1000 object records"
            raise CalculationLimitError(error_message)
        return tuple(RecordReference(object_key, item) for item in ids)

    async def visible(
        self, reference: RecordReference, selection: RecordSelection
    ) -> bool:
        definition = self.catalogue.objects[reference.object_key]
        found = await self.executor.scalar(
            select(identity_table.c.id).where(
                identity_table.c.id == reference.record_id,
                identity_table.c.object_id == definition.id,
                identity_table.c.deleted_at.is_(None),
                selection_predicate(
                    definition, selection, tables=await self.query_tables()
                ),
            )
        )
        return found is not None

    async def pages(
        self, object_key: str
    ) -> AsyncIterator[tuple[RecordReference, ...]]:
        """Bounded schema-transition pages; no engine or row cache spans pages."""
        definition = self.catalogue.objects[object_key]
        cursor = None
        page_size = 100
        while True:
            statement = select(identity_table.c.id).where(
                identity_table.c.object_id == definition.id
            )
            if cursor is not None:
                statement = statement.where(identity_table.c.id > cursor)
            ids = tuple(
                (
                    await self.executor.execute(
                        statement.order_by(identity_table.c.id).limit(page_size)
                    )
                ).scalars()
            )
            if not ids:
                return
            yield tuple(RecordReference(object_key, item) for item in ids)
            cursor = ids[-1]

    async def ancestors(
        self,
        reference: RecordReference,
        steps: tuple[PathStep, ...],
        budget: Budget,
    ) -> tuple[RecordReference, ...]:
        current = (reference,)
        for step in reversed(steps):
            table = (await self.query_tables()).relation(step.relation)
            parent = table.c.target_id if step.reverse else table.c.source_id
            child = table.c.source_id if step.reverse else table.c.target_id
            definition = self.catalogue.objects[step.object_key]
            typed_target = (
                table.c.target_object_id
                == self.catalogue.objects[
                    step.object_key if step.reverse else step.target_key
                ].id
                if "target_object_id" in table.c
                else true()
            )
            budget.spend()
            ids = tuple(
                (
                    await self.executor.execute(
                        select(parent)
                        .distinct()
                        .join(identity_table, parent == identity_table.c.id)
                        .where(
                            child.in_([item.record_id for item in current]),
                            identity_table.c.object_id == definition.id,
                            typed_target,
                        )
                        .order_by(parent)
                        .limit(MAX_RECORDS + 1)
                    )
                ).scalars()
            )
            if len(ids) > MAX_RECORDS:
                error_message = "Reverse calculation path exceeds 1000 records"
                raise CalculationLimitError(error_message)
            current = tuple(RecordReference(step.object_key, item) for item in ids)
            if not current:
                break
        return current
