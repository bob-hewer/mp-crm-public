"""Kanban counts and cards respect row and field access before aggregation."""

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, cast

if TYPE_CHECKING:
    from decimal import Decimal

    from mp_crm.presentation.query_models import ColumnSummary
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import RecordQuery, TaskWorkspaceQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_hydration import RelationHydration
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.access.task_workspace import task_membership
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_text
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.i_order_repository import IOrderRepository
from mp_crm.presentation.i_view_queries import IViewQueries
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.payload_reuse import PayloadReuse, payload_revision
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import PresentationRecords, display_fields
from mp_crm.presentation.requests import KanbanBoardQuery, KanbanPageQuery
from mp_crm.presentation.selection_dependencies import selection_dependencies
from mp_crm.presentation.specs import KanbanSpec
from mp_crm.records.codec import encode
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.models import RecordResult
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.selection import TaskWorkspaceSelection
from mp_crm.records.serialization import record_payload
from mp_crm.records.task_boards import TaskBoard

MAX_PAGE_SIZE = 100
MAX_COLUMN_KEY_LENGTH = 120


@dataclass(frozen=True, slots=True)
class KanbanQueryPorts:
    access: PresentationAccess
    queries: IViewQueries
    records: PresentationRecords
    order: IOrderRepository
    coloring: RecordColoring
    layouts: LayoutQueries
    task_boards: TaskBoardSettings
    record_queries: AuthorizedRecordQueries


class KanbanQueries:
    def __init__(self, uow: IUnitOfWork, ports: KanbanQueryPorts) -> None:
        self._uow = uow
        self._access = ports.access
        self._queries = ports.queries
        self._records = ports.records
        self._order = ports.order
        self._coloring = ports.coloring
        self._layouts = ports.layouts
        self._task_boards = ports.task_boards
        self._record_queries = ports.record_queries

    async def _source(
        self, actor: UUID, key: str, workspace: TaskWorkspaceQuery | None
    ) -> tuple[
        RecordDecision, KanbanSpec, TaskWorkspaceSelection | None, TaskBoard | None
    ]:
        decision, ui = await self._access.resolve(
            actor, key, "table" if workspace else "kanban"
        )
        if workspace is None:
            if ui.kanban is None:
                fail_value("Kanban is disabled")
            return decision, ui.kanban, None, None
        membership = task_membership(decision, workspace)
        if membership is None or not decision.field_readable("stageId"):
            raise AccessDeniedError
        owner = membership.list_id or membership.crm_id
        if owner is None or not (workspace.backlog or workspace.board_id):
            fail_value("A task kanban requires a board or backlog")
        catalog = await self._task_boards.in_transaction(actor, owner)
        board = next(
            (item for item in catalog.boards if item.id == workspace.board_id), None
        )
        if board is None and not workspace.backlog:
            raise AccessDeniedError
        spec = KanbanSpec(
            status_field="stageId",
            aggregate_field=board.aggregate_field if board else None,
            aggregate_operation=board.aggregate_operation if board else "sum",
        )
        return decision, spec, membership, board

    async def _read_cards(
        self,
        decision: RecordDecision,
        ids: tuple[UUID, ...],
        fields: frozenset[str],
        membership: TaskWorkspaceSelection | None,
    ) -> tuple[RecordResult, ...]:
        if membership is not None:
            fields |= display_fields(
                decision, ("boardId", "typeId", "stageId", "workflowStatus"), None
            )
        rows = await self._records.read(decision, ids, fields=fields)
        if (
            membership is not None
            and decision.field_readable("assignee")
            and decision.graph
            and any(rel.key == "assignee" for rel in decision.definition.relations)
        ):
            return await self._record_queries.hydrate(
                decision, rows, RelationHydration(("assignee",), 1)
            )
        return rows

    async def columns(
        self,
        actor_id: UUID,
        object_key: str,
        filters: object | None = None,
        search: str | None = None,
    ) -> dict[str, object]:
        return await self._read_board(actor_id, object_key, filters, search)

    async def board(
        self, actor_id: UUID, object_key: str, query: KanbanBoardQuery
    ) -> dict[str, object]:
        return await self._read_board(
            actor_id, object_key, query.filters, query.search, query
        )

    async def _read_board(
        self,
        actor_id: UUID,
        object_key: str,
        filters: object | None,
        search: str | None,
        query: KanbanBoardQuery | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision, spec, membership, task_board = await self._source(
                actor_id, object_key, query.task_workspace if query else None
            )
            if query is not None and query.sort_direction not in {"asc", "desc"}:
                fail_value("Invalid sort direction")
            decision.validate_query((), spec.status_field)
            selection = decision.query_plan(
                filters,
                sort_field=query.sort_field if query else None,
                sort_direction=query.sort_direction if query else "asc",
                search=search,
            )
            selection = scoped_plan(selection, membership)
            aggregate = (
                spec.aggregate_field
                if spec.aggregate_field
                and decision.query_field_readable(spec.aggregate_field)
                else None
            )
            summaries = await self._queries.kanban_columns(
                selection,
                spec.status_field,
                aggregate,
                spec.aggregate_operation,
            )
            totals = {item.key: item for item in summaries}
            options = board_options(decision, spec, membership, task_board)
            columns: list[dict[str, object]] = []
            if None in totals or (membership and membership.backlog):
                columns.append(
                    {
                        "kind": "unassigned",
                        "optionKey": None,
                        "label": ui_message("ru", "noStatus", {}),
                        "labelKey": "noStatus",
                        "count": totals[None].count if None in totals else 0,
                        "canCreate": False,
                        "canDrop": False,
                    }
                )
            status = decision.definition.field(spec.status_field)
            editable = status.effective_editability == "editable"
            pipeline = await self._access.pipeline_creation(decision, spec.status_field)
            creation_keys = (
                {model.start.key for model in pipeline.pipelines if model.active}
                if pipeline is not None
                else None
            )
            if task_board:
                creation_keys = {
                    str(stage_id) for stage_id in task_board.entry_stage_ids
                }
            configured_options = {str(option["key"]): option for option in options}
            for option in (
                options
                if spec.column_options is None
                else [configured_options[key] for key in spec.column_options]
            ):
                key = str(option["key"])
                summary = totals.get(key)
                column: dict[str, object] = {
                    "kind": "option",
                    "optionKey": key,
                    "label": option["label"],
                    "color": option["color"],
                    "count": summary.count if summary else 0,
                    "canCreate": editable
                    and decision.field_writable(spec.status_field, "create")
                    and (not spec.create_in or key in spec.create_in)
                    and (creation_keys is None or key in creation_keys),
                    "canDrop": editable
                    and decision.field_writable(spec.status_field, "update"),
                }
                columns.append(column)
            columns.extend(
                {
                    "kind": "obsolete",
                    "optionKey": summary.key,
                    "label": summary.key,
                    "count": summary.count,
                    "canCreate": False,
                    "canDrop": False,
                }
                for summary in summaries
                if summary.key is not None and summary.key not in configured_options
            )
            if aggregate:
                add_aggregates(columns, totals, decision, spec, aggregate)
            response: dict[str, object] = {
                "objectKey": object_key,
                "statusField": spec.status_field,
                "columns": columns,
                "boardRevision": await self._order.board_revision(
                    decision.definition, spec.status_field
                ),
                "modelRevision": decision.model_revision,
                "payloadRevision": payload_revision(decision),
                "policyRevision": decision.policy.revision,
                "selectionDependencies": selection_dependencies(
                    decision,
                    RecordQuery(
                        filters=filters,
                        search=search,
                        sort_field=query.sort_field if query else None,
                        task_workspace=query.task_workspace if query else None,
                    ),
                    spec.coloring,
                    (spec.status_field,)
                    + ((spec.aggregate_field,) if spec.aggregate_field else ()),
                ),
            }
            if query is not None:
                page_keys = tuple(
                    cast("str | None", column["optionKey"]) for column in columns[:1000]
                )
                limit = min(50, max(1, 1000 // max(1, len(columns))))
                selected = await self._queries.kanban_board_ids(
                    selection, spec.status_field, page_keys, limit
                )
                ids = tuple(key for page in selected.values() for key in page.ids)
                layout = await self._layouts.for_decision(decision, "kanban")
                fields = display_fields(
                    decision,
                    (
                        spec.status_field,
                        aggregate,
                        *cast("list[str]", layout["fields"]),
                    ),
                    spec.coloring,
                )
                rows = await self._read_cards(decision, ids, fields, membership)
                colors, live = await self._coloring.decorate(
                    decision, spec.coloring, rows
                )
                payloads = {
                    row.id: record_payload(row)
                    | (
                        {"presentationColor": colors[row.id]}
                        if row.id in colors
                        else {}
                    )
                    | ({"presentationRules": live[row.id]} if row.id in live else {})
                    for row in rows
                }
                reuse = PayloadReuse(decision, query.known_records)
                payloads = {
                    key: reuse.project(value) for key, value in payloads.items()
                }
                response["pages"] = [
                    {
                        "optionKey": option,
                        "items": [
                            payloads[key]
                            for key in selected[option].ids
                            if key in payloads
                        ],
                        "hasMore": selected[option].has_more,
                        "offset": 0,
                        "boardRevision": response["boardRevision"],
                        "modelRevision": decision.model_revision,
                        "payloadRevision": response["payloadRevision"],
                        "policyRevision": decision.policy.revision,
                        "selectionDependencies": response["selectionDependencies"],
                    }
                    for option in page_keys
                ]
            if membership and membership.backlog:
                label_backlog(columns, response)
            return response

        return await self._uow.execute(operation, read=True)

    async def cards(
        self, actor_id: UUID, object_key: str, query: KanbanPageQuery
    ) -> dict[str, object]:
        option, limit, offset, filters = (
            query.option,
            query.limit,
            query.offset,
            query.filters,
        )

        async def operation() -> dict[str, object]:
            if (
                type(limit) is not int
                or not 1 <= limit <= MAX_PAGE_SIZE
                or type(offset) is not int
                or offset < 0
            ):
                fail_value("Invalid kanban pagination")
            if option is not None and (
                not is_text(option) or len(option) > MAX_COLUMN_KEY_LENGTH
            ):
                fail_value("Invalid kanban column key")
            decision, spec, membership, task_board = await self._source(
                actor_id, object_key, query.task_workspace
            )
            if membership and membership.backlog:
                if option != "backlog":
                    fail_value("Unknown backlog column")
            elif task_board and not any(
                str(stage.id) == option for stage in task_board.stages
            ):
                fail_value("Unknown board stage")
            if query.sort_direction not in {"asc", "desc"}:
                fail_value("Invalid sort direction")
            decision.validate_query((), spec.status_field)
            selected = await self._queries.kanban_ids(
                scoped_plan(
                    decision.query_plan(
                        filters,
                        sort_field=query.sort_field,
                        sort_direction=query.sort_direction,
                        search=query.search,
                    ),
                    membership,
                ),
                spec.status_field,
                None if membership and membership.backlog else option,
                limit,
                offset,
            )
            layout = await self._layouts.for_decision(decision, "kanban")
            rows = await self._read_cards(
                decision,
                selected.ids,
                fields=display_fields(
                    decision,
                    (
                        spec.status_field,
                        spec.aggregate_field,
                        *cast("list[str]", layout["fields"]),
                    ),
                    spec.coloring,
                ),
                membership=membership,
            )
            colors, live = await self._coloring.decorate(decision, spec.coloring, rows)
            reuse = PayloadReuse(decision, query.known_records)
            return {
                "items": [
                    reuse.project(
                        record_payload(row)
                        | (
                            {"presentationColor": colors[row.id]}
                            if row.id in colors
                            else {}
                        )
                        | (
                            {"presentationRules": live[row.id]}
                            if row.id in live
                            else {}
                        )
                    )
                    for row in rows
                ],
                "hasMore": selected.has_more,
                "offset": offset,
                "boardRevision": await self._order.board_revision(
                    decision.definition, spec.status_field
                ),
                "modelRevision": decision.model_revision,
                "payloadRevision": payload_revision(decision),
                "policyRevision": decision.policy.revision,
                "selectionDependencies": selection_dependencies(
                    decision,
                    RecordQuery(
                        filters=filters,
                        search=query.search,
                        sort_field=query.sort_field,
                        task_workspace=query.task_workspace,
                    ),
                    spec.coloring,
                    (spec.status_field,)
                    + ((spec.aggregate_field,) if spec.aggregate_field else ()),
                ),
            }

        return await self._uow.execute(operation, read=True)


def scoped_plan(
    plan: RecordQueryPlan, membership: TaskWorkspaceSelection | None
) -> RecordQueryPlan:
    if membership is None:
        return plan
    return replace(plan, selection=replace(plan.selection, task_workspace=membership))


def board_options(
    decision: RecordDecision,
    spec: KanbanSpec,
    membership: TaskWorkspaceSelection | None,
    task_board: TaskBoard | None,
) -> list[dict[str, object]]:
    if membership is None:
        return cast(
            "list[dict[str, object]]",
            decision.definition.field(spec.status_field).config["options"],
        )
    if task_board:
        return [
            {"key": str(stage.id), "label": stage.label, "color": stage.color}
            for stage in task_board.stages
        ]
    return []


def add_aggregates(
    columns: list[dict[str, object]],
    totals: dict[str | None, "ColumnSummary"],
    decision: RecordDecision,
    spec: KanbanSpec,
    aggregate: str,
) -> None:
    integer_total = spec.aggregate_operation == "count" or (
        readable_field(decision.definition, aggregate).value_type
        in {"integer", "duration"}
        and spec.aggregate_operation != "avg"
    )
    for column in columns:
        summary = totals.get(cast("str | None", column["optionKey"]))
        total = summary.total if summary is not None else None
        if total is None and spec.aggregate_operation in {"sum", "count"}:
            total = 0
        # PostgreSQL SUM(bigint) returns numeric; preserve the logical
        # output type.
        column["aggregate"] = {
            "operation": spec.aggregate_operation,
            "field": aggregate,
            "value": None
            if total is None
            else int(cast("Decimal | int", total))
            if integer_total
            else str(total)
            if readable_field(decision.definition, aggregate).value_type
            in {"decimal", "currency"}
            or spec.aggregate_operation == "avg"
            else encode(total),
        }


def label_backlog(
    columns: list[dict[str, object]], response: dict[str, object]
) -> None:
    for entry in columns + cast("list[dict[str,object]]", response.get("pages", [])):
        entry["optionKey"] = "backlog"
        if "kind" in entry:
            entry.update(
                kind="option",
                label=ui_message("ru", "kanbanBacklog", {}),
                labelKey="kanbanBacklog",
                canDrop=True,
            )
