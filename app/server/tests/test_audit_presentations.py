"""Saved audit fields use readable demand and existing identity SQL columns."""

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING, TypeVar, cast
from unittest.mock import AsyncMock, MagicMock, Mock
from uuid import uuid4

import pytest
from sqlalchemy.dialects.postgresql import dialect
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission, RecordPage, RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.contracts import TransactionOperation
from mp_crm.orm.presentation.view_queries import ViewQueries
from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.i_order_repository import IOrderRepository
from mp_crm.presentation.kanban_queries import KanbanQueries, KanbanQueryPorts
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.layouts import parse_layout
from mp_crm.presentation.query_models import SelectedIds
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import PresentationRecords
from mp_crm.presentation.table_queries import TableQueries
from mp_crm.records.codec import encode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.serialization import record_payload
from mp_crm.records.storage import identity_table, record_table
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    from sqlalchemy.sql import Select

    from mp_crm.records.projection import RecordProjection

T = TypeVar("T")
AUDIT_KEYS = ("createdAt", "updatedAt", "createdBy", "updatedBy")


class DirectRead:
    async def execute(
        self, operation: TransactionOperation[T], *, read: bool = False
    ) -> T:
        assert read
        return await operation()


def model(*, aggregate: dict[str, object] | None = None) -> ObjectDefinition:
    kanban: dict[str, object] = {"enabled": True, "statusField": "status"}
    if aggregate is not None:
        kanban["aggregate"] = aggregate
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "AuditExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "status": {
                    "type": "enum",
                    "config": {"options": [{"key": "new", "label": "New"}]},
                },
            },
            "ui": {"recordViews": {"kanban": kanban}},
        }
    )


def decision(
    definition: ObjectDefinition, *, denied: str | None = None
) -> RecordDecision:
    permissions = (Permission(definition.key, "*", "all"),)
    if denied is not None:
        permissions += (Permission(definition.key, "read", "denied", denied),)
    return RecordDecision(definition, crm_policy(1, permissions), actor_id=uuid4())


def access(current: RecordDecision) -> PresentationAccess:
    authorization = AsyncMock(spec=RecordAuthorization)
    authorization.resolve.return_value = current
    return PresentationAccess(authorization, AsyncMock(spec=PipelineStore))


def record() -> RecordResult:
    return RecordResult(
        "AuditExample",
        uuid4(),
        1,
        datetime(2026, 11, 27, tzinfo=UTC),
        datetime(2026, 11, 28, tzinfo=UTC),
        None,
        {"name": "Visible", "status": "new"},
        created_by=uuid4(),
        updated_by=uuid4(),
    )


def sql_views(
    definition: ObjectDefinition, rows: tuple[dict[str, object], ...]
) -> tuple[ViewQueries, MagicMock]:
    result = Mock()
    result.mappings.return_value = rows
    result.scalars.return_value = tuple(row["id"] for row in rows if "id" in row)
    session = MagicMock(spec=AsyncSession)
    session.execute = AsyncMock(return_value=result)
    uow = Mock(spec=SqlAlchemyUnitOfWork, session=session)
    registry = Mock(spec=Registry)
    registry.table = AsyncMock(return_value=record_table(definition))
    registry.query_tables.return_value = QueryTables()
    return ViewQueries(uow, registry), session


def statement_sql(session: MagicMock) -> str:
    call = session.execute.await_args
    assert call is not None
    statement = cast("Select[*tuple[object, ...]]", call.args[0])
    return str(statement.compile(dialect=dialect()))


def kanban(current: RecordDecision, views: ViewQueries) -> KanbanQueries:
    order = AsyncMock(spec=IOrderRepository)
    order.board_revision.return_value = 1
    return KanbanQueries(
        DirectRead(),
        KanbanQueryPorts(
            access(current),
            views,
            Mock(spec=PresentationRecords),
            order,
            Mock(spec=RecordColoring),
            Mock(spec=LayoutQueries),
            Mock(spec=TaskBoardSettings),
            Mock(spec=AuthorizedRecordQueries),
        ),
    )


def test_saved_audit_table_columns_reach_the_record_query() -> None:
    definition = model()
    current = decision(definition)
    layout = parse_layout(
        {
            "formatVersion": 2,
            "entity": definition.key,
            "kind": "list",
            "blocks": [
                {
                    "key": "block",
                    "rows": [
                        {
                            "key": "row",
                            "columns": [
                                {"key": f"column{index}", "fields": [key]}
                                for index, key in enumerate(("name", *AUDIT_KEYS))
                            ],
                        }
                    ],
                }
            ],
        },
        definition,
    ).payload()
    layouts = AsyncMock(spec=LayoutQueries)
    layouts.get.return_value = layout
    layouts.table_coloring.return_value = None
    row = record()
    records = AsyncMock(spec=AuthorizedRecordQueries)
    records.page.return_value = RecordPage((row,), 1, 1)
    coloring = AsyncMock(spec=RecordColoring)
    coloring.decorate.return_value = ({}, {})
    table = TableQueries(
        DirectRead(),
        records,
        layouts,
        access(current),
        coloring,
        AsyncMock(spec=PresentationRecords),
    )

    result = asyncio.run(table.page(uuid4(), definition.key, RecordQuery()))

    call = records.page.await_args
    assert call is not None
    assert set(call.kwargs["fields"]) == {"name", *AUDIT_KEYS}
    assert result["layout"] == layout
    assert result["items"] == [record_payload(row)]


@pytest.mark.parametrize("denied", [None, "updatedBy"])
def test_presentation_audit_demand_keeps_physical_projection_and_acl(
    denied: str | None,
) -> None:
    definition = model()
    current = decision(definition, denied=denied)
    original = record()
    reader = AsyncMock(spec=RecordReader)
    reader.list.return_value = (original,)
    records = PresentationRecords(reader, CalculationVisibility())

    (row,) = asyncio.run(
        records.read(current, (original.id,), fields=frozenset({"name", *AUDIT_KEYS}))
    )

    call = reader.list.await_args
    assert call is not None
    projection = cast("RecordProjection", call.kwargs["projection"])
    assert projection.field_ids == frozenset({definition.field("name").id})
    assert row.values == {"name": "Visible"}
    payload = record_payload(row)
    expected = {
        "createdAt": encode(original.created_at),
        "updatedAt": encode(original.updated_at),
        "createdBy": str(original.created_by),
        "updatedBy": str(original.updated_by),
    }
    for key, value in expected.items():
        if key == denied:
            assert key not in payload
        else:
            assert payload[key] == value


@pytest.mark.parametrize(
    ("key", "column"),
    [
        ("createdAt", "created_at"),
        ("updatedAt", "updated_at"),
        ("createdBy", "created_by_user_id"),
        ("updatedBy", "updated_by_user_id"),
    ],
)
def test_kanban_audit_sorts_use_identity_columns_in_both_page_paths(
    key: str,
    column: str,
) -> None:
    definition = model()
    query = decision(definition).query_plan(sort_field=key, sort_direction="desc")
    record_id = uuid4()
    views, session = sql_views(definition, ({"id": record_id, "option": "new"},))
    operand = f"{identity_table.name}.{column}"
    if key in {"createdBy", "updatedBy"}:
        operand = f"CAST({operand} AS VARCHAR)"

    async def scenario() -> None:
        page = await views.kanban_ids(query, "status", "new", 20, 0)
        assert page == SelectedIds((record_id,), has_more=False)
        assert f"ORDER BY {operand} DESC NULLS LAST" in statement_sql(session)
        pages = await views.kanban_board_ids(query, "status", ("new",), 20)
        assert pages == {"new": SelectedIds((record_id,), has_more=False)}
        assert f"ORDER BY {operand} DESC NULLS LAST" in statement_sql(session)

    asyncio.run(scenario())


@pytest.mark.parametrize("operation", ["min", "max"])
@pytest.mark.parametrize(
    ("key", "column"), [("createdAt", "created_at"), ("updatedAt", "updated_at")]
)
def test_kanban_audit_date_aggregates_publish_query_and_serialize(
    key: str,
    column: str,
    operation: str,
) -> None:
    definition = model(aggregate={"field": key, "operation": operation})
    current = decision(definition)
    stamp = datetime(2026, 11, 28, tzinfo=UTC)
    views, session = sql_views(
        definition, ({"option": "new", "count": 2, "total": stamp},)
    )

    result = asyncio.run(kanban(current, views).columns(uuid4(), definition.key))

    columns = cast("list[dict[str, object]]", result["columns"])
    assert columns[0]["aggregate"] == {
        "operation": operation,
        "field": key,
        "value": encode(stamp),
    }
    assert f"{operation}({identity_table.name}.{column})" in statement_sql(session)


def test_kanban_omits_denied_audit_aggregate() -> None:
    definition = model(aggregate={"field": "updatedAt", "operation": "max"})
    current = decision(definition, denied="updatedAt")
    views, session = sql_views(definition, ({"option": "new", "count": 2},))

    result = asyncio.run(kanban(current, views).columns(uuid4(), definition.key))

    columns = cast("list[dict[str, object]]", result["columns"])
    assert "aggregate" not in columns[0]
    assert f"{identity_table.name}.updated_at" not in statement_sql(session)
