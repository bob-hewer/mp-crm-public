"""Table presentation composes the existing page contract and projected layout."""

from typing import TYPE_CHECKING, cast
from uuid import UUID

from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_hydration import RelationHydration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.options.rule_conditions import option_rules
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.payload_reuse import (
    KnownRecords,
    PayloadReuse,
    payload_revision,
)
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import (
    PresentationRecords,
    coloring_fields,
    display_fields,
)
from mp_crm.presentation.selection_dependencies import selection_dependencies
from mp_crm.records.field_catalogue import readable_field, readable_fields
from mp_crm.records.field_rules import presentation_rules, rule_dependencies
from mp_crm.records.filters import (
    DynamicFilter,
    FieldRuleScope,
    iter_filters,
    parse_filters,
)
from mp_crm.records.serialization import record_payload

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision

_SUMMARY_FIELDS = {
    "TaskList": frozenset({"bookingEnabled", "color", "icon", "position", "isPrivate"}),
    "Tag": frozenset({"color", "isPrivate"}),
    "Task": frozenset(
        {
            "boardId",
            "stageId",
            "typeId",
            "workflowStatus",
            "taskOutcome",
            "isCrmRoot",
            "completed",
            "priority",
            "dueAt",
            "startAt",
            "scheduledEndAt",
            "allDay",
        }
    ),
}


class TableQueries:
    def __init__(  # noqa: PLR0913 - table rows, layouts, access and selected record decoration
        self,
        uow: IUnitOfWork,
        records: AuthorizedRecordQueries,
        layouts: LayoutQueries,
        access: PresentationAccess,
        coloring: RecordColoring,
        projection: PresentationRecords,
    ) -> None:
        self._uow = uow
        self._records = records
        self._layouts = layouts
        self._access = access
        self._coloring = coloring
        self._projection = projection

    async def page(
        self,
        actor_id: UUID,
        object_key: str,
        query: RecordQuery,
        *,
        hydration: RelationHydration | None = None,
        known_records: KnownRecords | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            layout = await self._layouts.get(actor_id, object_key, "list")
            decision, ui = await self._access.resolve(actor_id, object_key, "table")
            spec = await self._layouts.table_coloring(decision, ui.table_coloring)
            relation_fields = (
                self._relation_columns(layout, decision, hydration.fields or ())
                if hydration is not None
                else ()
            )
            dependencies = selection_dependencies(
                decision, query, spec, relation_fields
            )
            fields = display_fields(
                decision,
                (
                    *self._display_fields(layout, decision),
                    *(ui.schedule_fields if ui.schedule or ui.calendar else ()),
                    *(dependencies or ()),
                ),
                spec,
            )
            options = hydration
            if options is not None:
                options = RelationHydration(
                    relation_fields if options.fields is None else options.fields,
                    options.limit,
                    frozenset(relation_fields),
                )
            page = await self._records.page(
                actor_id,
                object_key,
                query,
                hydration=options,
                fields=tuple(sorted(fields)),
            )
            colors, live = await self._coloring.decorate(decision, spec, page.items)
            reuse = PayloadReuse(decision, known_records)
            return {
                "items": [
                    reuse.project(
                        record_payload(item)
                        | (
                            {"presentationColor": colors[item.id]}
                            if item.id in colors
                            else {}
                        )
                        | (
                            {"presentationRules": live[item.id]}
                            if item.id in live
                            else {}
                        )
                    )
                    for item in page.items
                ],
                "total": page.total,
                "policyRevision": page.policy_revision,
                "modelRevision": decision.model_revision,
                "payloadRevision": payload_revision(decision),
                "layout": layout,
                "selectionDependencies": dependencies,
            }

        return await self._uow.execute(operation, read=True)

    async def colors(
        self, actor_id: UUID, object_key: str, record_ids: tuple[UUID, ...]
    ) -> dict[str, object]:
        """Refresh only the authorized decoration of rows already on screen."""

        async def operation() -> dict[str, object]:
            decision, ui = await self._access.resolve(actor_id, object_key, "table")
            spec = await self._layouts.table_coloring(decision, ui.table_coloring)
            rows = await self._projection.read(
                decision,
                tuple(dict.fromkeys(record_ids)),
                fields=coloring_fields(decision, spec),
            )
            colors, live = await self._coloring.decorate(decision, spec, rows)
            return {
                "items": [
                    {
                        "id": str(row.id),
                        "version": row.version,
                        "presentationColor": colors.get(row.id),
                        "presentationRules": live.get(row.id, []),
                    }
                    for row in rows
                ]
            }

        return await self._uow.execute(operation, read=True)

    @staticmethod
    def _display_fields(
        layout: dict[str, object], decision: RecordDecision
    ) -> tuple[str, ...]:
        definition = decision.definition
        visible = {
            key
            for block in cast("list[dict[str, object]]", layout.get("blocks", []))
            for row in cast("list[dict[str, object]]", block["rows"])
            for column in cast("list[dict[str, object]]", row["columns"])
            for key in cast("list[str]", column["fields"])
            if decision.field_readable(key)
        }
        # A saved list can predate the stage indicators offered by the picker.
        visible.update(
            field.key
            for field in definition.fields
            if field.config.get("pipelineRole") in ("duration", "enteredAt")
            and decision.field_readable(field.key)
        )
        demanded = visible | {definition.title_field}
        summary = _SUMMARY_FIELDS.get(definition.key, frozenset())
        demanded.update(
            field.key for field in definition.fields if field.key in summary
        )
        demanded.update(
            key for key in (definition.owner_field, definition.group_field) if key
        )
        image = next(
            (field for field in definition.fields if field.type == "image"), None
        )
        if image is not None:
            # RecordTable renders the service image beside the title, independently
            # of whether the image field is also a visible list column.
            demanded.add(image.key)
        for key in visible:
            field = readable_field(definition, key)
            for _, raw in presentation_rules(field):
                demanded.update(
                    key
                    for item in iter_filters(
                        parse_filters(raw, definition, rule_scope=FieldRuleScope())
                    )
                    for key in rule_dependencies(item)
                )
            for rule in option_rules(field.config.get("optionRules", []), definition):
                if rule.input == "current":
                    for item in iter_filters(rule.parsed):
                        demanded.add(item.field)
                        if isinstance(item, DynamicFilter):
                            demanded.update(
                                path.split(".")[0] for path in item.operand.paths
                            )
            if field.config.get("pipelineRole") == "status":
                demanded.update(
                    candidate.key
                    for candidate in definition.fields
                    if candidate.config.get("pipelineRole") == "model"
                )
        known = {field.key for field in readable_fields(definition)}
        return tuple(sorted(demanded & known))

    @staticmethod
    def _relation_columns(
        layout: dict[str, object],
        decision: RecordDecision,
        requested: tuple[str, ...],
    ) -> tuple[str, ...]:
        """Select from the already-published list layout, not card visibility UX."""
        fields = {
            field.key: field
            for field in decision.definition.fields
            if field.type in {"relation", "relation_many"}
            and field.presentation_list
            and field.key != decision.definition.title_field
        }
        keys = (
            key
            for block in cast("list[dict[str, object]]", layout.get("blocks", []))
            for row in cast("list[dict[str, object]]", block["rows"])
            for column in cast("list[dict[str, object]]", row["columns"])
            for key in cast("list[str]", column["fields"])
            if key in fields and decision.field_readable(key)
        )
        shared_tags = (
            relation.source_field
            for relation in decision.definition.relations
            if (
                relation.shared_tags
                and relation.source_field in requested
                and decision.field_readable(relation.source_field)
            )
        )
        assignee = (
            ("assignee",)
            if decision.definition.key == "Task"
            and "assignee" in requested
            and "assignee" in fields
            and decision.field_readable("assignee")
            else ()
        )
        return tuple(dict.fromkeys((*keys, *shared_tags, *assignee)))
