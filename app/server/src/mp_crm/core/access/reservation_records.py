"""Persist authorized calendar commands through normal scalar and relation writers."""

from uuid import UUID

from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.records.errors import fail_not_found, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value
from mp_crm.relations.writer import RelationPlan, RelationWriter


class ReservationRecords:
    def __init__(
        self, store: ResourceStore, writer: RecordWriter, relations: RelationWriter
    ) -> None:
        self.store, self.writer, self.relations = store, writer, relations

    async def save(
        self, actor: UUID, key: str, identifier: UUID | None, values: dict[str, object]
    ) -> RecordResult:
        graph = await self.store.graph()
        fields = {
            "Booking": {"task", "responsible"},
            "Occupancy": {"task", "resource", "performer", "booking"},
        }[key]
        scalars = {k: v for k, v in values.items() if k not in fields}
        if identifier:
            row = await self.store.record(key, identifier)
            if row is None:
                fail_not_found("Reservation was not found")
        else:
            row = await self.writer.create(key, scalars, actor_id=actor)
        ref = RecordReference(key, row.id)
        replacements = tuple(
            replacement_from_value(RelationEndpoint(graph.get(key, k), ref), values[k])
            for k in sorted(fields)
            if k in values
        )

        async def guard(plan: RelationPlan) -> None:
            # Forward values come from the authorized targets, task or assignee.
            if (
                plan.endpoint.reverse
                or plan.endpoint.anchor != ref
                or plan.endpoint.field not in fields
            ):
                fail_value("Invalid reservation relation")

        changed = await self.relations.replace_all(
            replacements,
            row.version,
            guard,
            preserve_anchor_version=True,
            actor_id=actor,
        )
        if identifier:
            return await self.writer.update(
                key,
                row.id,
                row.version,
                scalars,
                force_version_bump=changed.changed,
                actor_id=actor,
            )
        return changed.anchor
