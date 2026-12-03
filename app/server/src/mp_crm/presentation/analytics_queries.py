"""Authorize analytic fields and filters before database aggregation."""

from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.presentation.analytics_repository import AnalyticsRepository
from mp_crm.presentation.analytics import AGGREGATES
from mp_crm.presentation.entity_ui import aggregate_supports
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import DynamicValueScope


def _validate_fields(
    decision: RecordDecision, aggregate: str, field: str | None, group_by: str | None
) -> dict[str, DynamicValueScope]:
    related: dict[str, DynamicValueScope] = {}
    for key in (field, group_by):
        if key is None:
            continue
        owner = decision
        leaf = key
        if "." in key:
            edge, leaf = key.split(".", 1)
            if "." in leaf:
                fail_value("Analytics fields support one relation hop")
            scope = relation_filter_scope(decision, edge)
            targets = (
                (scope.relation.source,) if scope.reverse else scope.relation.targets
            )
            if len(targets) != 1 or targets[0].id == decision.definition.id:
                fail_value("Choose a relation to a single, different object type")
            target = targets[0]
            owner = replace(decision, definition=target)
            related[key] = DynamicValueScope(key, target, leaf, scope)
        known = {item.key: item for item in readable_fields(owner.definition)}
        if leaf not in known or not owner.query_field_readable(leaf):
            raise AccessDeniedError
        definition = known[leaf]
        if (
            definition.archived
            or definition.virtual
            or (
                key == field
                and not aggregate_supports(aggregate, definition.value_type)
            )
            or (
                key == group_by
                and definition.value_type
                not in {
                    "short_text",
                    "long_text",
                    "url",
                    "email",
                    "phone",
                    "enum",
                    "boolean",
                    "integer",
                    "duration",
                    "date",
                    "datetime",
                    "decimal",
                    "currency",
                }
            )
        ):
            fail_value("Unsupported aggregate field type")
    return related


class AnalyticsQueries:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        repository: AnalyticsRepository,
        reader: RecordReader,
    ) -> None:
        self._uow, self._authorization, self._repository, self._reader = (
            uow,
            authorization,
            repository,
            reader,
        )

    async def aggregate(  # noqa: PLR0913 - explicit metric dimensions and optional anchor
        self,
        actor: UUID,
        object_key: str,
        aggregate: str,
        field: str | None,
        group_by: str | None,
        filters: list[object],
        scope: tuple[str, UUID, str | None] | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision, plan = await self.plan(actor, object_key, filters, scope)
            if aggregate not in AGGREGATES or (aggregate != "count" and field is None):
                fail_value("Invalid aggregate")
            related = _validate_fields(decision, aggregate, field, group_by)
            result = await self._repository.aggregate(
                plan, aggregate, field, group_by, related
            )
            return result | {
                "dependencies": sorted(
                    {object_key, *(item.definition.key for item in related.values())}
                    | ({scope[0]} if scope else set())
                )
            }

        return await self._uow.execute(operation, read=True)

    async def plan(
        self,
        actor: UUID,
        object_key: str,
        filters: list[object],
        scope: tuple[str, UUID, str | None] | None = None,
    ) -> tuple[RecordDecision, RecordQueryPlan]:
        """Bind an analytics query inside the caller-owned read transaction."""
        decision = await self._authorization.resolve(actor, object_key)
        decision.require("read")
        effective = list(filters)
        scoped_id: UUID | None = None
        if scope is not None:
            anchor_key, anchor_id, relation_field = scope
            anchor = await self._authorization.resolve(
                actor, anchor_key, reference=True
            )
            anchor.require("read")
            await self._reader.get(
                anchor_key,
                anchor_id,
                selection=anchor.selection("read"),
                projection=anchor.read_projection(),
            )
            if relation_field:
                effective.append(
                    {
                        "field": relation_field,
                        "op": "has",
                        "value": {
                            "objectKey": anchor_key,
                            "recordId": str(anchor_id),
                        },
                    }
                )
            elif anchor_key == object_key:
                scoped_id = anchor_id
            else:
                fail_value("A record-scoped aggregate requires a relation field")
        plan = decision.query_plan(effective)
        if scoped_id is not None:
            plan = replace(
                plan, selection=replace(plan.selection, record_ids=(scoped_id,))
            )
        return decision, plan

    async def activity(
        self, actor: UUID, object_key: str, filters: list[object]
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor, object_key)
            decision.require("read_feed")
            if not decision.definition.feed_enabled:
                raise AccessDeniedError
            plan = decision.query_plan(filters)
            plan = replace(
                plan,
                selection=replace(
                    plan.selection,
                    visibility=decision.selection("read", "read_feed").visibility,
                ),
            )
            allowed = {
                field.key: str(field.id)
                for field in readable_fields(decision.definition)
                if field.show_in_feed and decision.field_readable(field.key)
            }
            items: list[dict[str, object]] = []
            for row in await self._repository.activity(plan, allowed):
                changes = row["changes"]
                if not is_string_object(changes):
                    continue
                fields = [
                    key
                    for key, change in changes.items()
                    if key in allowed
                    and is_string_object(change)
                    and change.get("fieldId") == allowed[key]
                ]
                if fields:
                    items.append(
                        {
                            "id": str(row["sequence"]),
                            "recordId": str(row["record_id"]),
                            "createdAt": str(row["created_at"]),
                            "eventType": row["event_type"],
                            "fields": fields,
                        }
                    )
            return {"items": items, "dependencies": [object_key]}

        return await self._uow.execute(operation, read=True)
