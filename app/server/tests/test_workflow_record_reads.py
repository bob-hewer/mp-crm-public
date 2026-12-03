import asyncio
from datetime import UTC, datetime
from unittest.mock import AsyncMock, Mock, call
from uuid import UUID, uuid4

import pytest
from pydantic import JsonValue, ValidationError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import PolicyState, RecordPage, RecordQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.workflows.i_human_repository import IWorkflowHumanRepository
from mp_crm.core.workflows.record_effects import RecordStep, WorkflowRecordEffects
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.records.models import FieldDefinition, ObjectDefinition, RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RelationSpec


def record_authorization() -> Mock:
    authorization = Mock(spec=RecordAuthorization)
    definition = ObjectDefinition(
        uuid4(),
        "Example",
        "name",
        (
            FieldDefinition(
                uuid4(),
                "name",
                "short_text",
                required=False,
                has_default=False,
                default=None,
            ),
        ),
        "{}",
    )
    authorization.resolve = AsyncMock(
        return_value=RecordDecision(definition, PolicyState(0, ()), administrator=True)
    )
    return authorization


def outputs() -> WorkflowRecordOutputs:
    return WorkflowRecordOutputs(
        record_authorization(),
        Mock(spec=AuthorizedRelationValues),
        Mock(spec=RecordReader),
    )


@pytest.mark.parametrize("limit", [100, 101, 500])
def test_workflow_read_pages_preserve_query_and_order(limit: int) -> None:
    total = 900
    actor = uuid4()
    now = datetime.now(UTC)
    rows = tuple(
        RecordResult("Example", UUID(int=i + 1), 1, now, now, None, {"name": str(i)})
        for i in range(limit)
    )
    queries = Mock(spec=AuthorizedRecordQueries)
    queries.page = AsyncMock(
        side_effect=[
            RecordPage(rows[start : start + 100], total, 1)
            for start in range(0, limit, 100)
        ]
    )
    waits = Mock(spec=IWorkflowHumanRepository)
    waits.pending_counts = AsyncMock(return_value={})
    effects = WorkflowRecordEffects(
        Mock(spec=AuthorizedRecordCommands),
        queries,
        record_authorization(),
        waits,
        outputs(),
    )
    filters: list[JsonValue] = [{"field": "name", "op": "is_not_null"}]
    result = asyncio.run(
        effects.execute(
            actor,
            "read",
            {
                "objectKey": "Example",
                "limit": limit,
                "offset": 7,
                "sortField": "name",
                "sortDirection": "desc",
                "filters": filters,
            },
        )
    )
    assert isinstance(result, dict)
    items = result["items"]
    assert isinstance(items, list)
    assert [item["id"] for item in items if isinstance(item, dict)] == [
        str(row.id) for row in rows
    ]
    assert result["total"] == total
    assert queries.page.await_args_list == [
        call(
            actor,
            "Example",
            RecordQuery(
                limit=min(100, limit - start),
                offset=7 + start,
                filters=filters,
                sort_field="name",
                sort_direction="desc",
            ),
        )
        for start in range(0, limit, 100)
    ]


def test_empty_workflow_read_stops_and_access_failure_is_not_partial_success() -> None:
    queries = Mock(spec=AuthorizedRecordQueries)
    queries.page = AsyncMock(return_value=RecordPage((), 0, 1))
    waits = Mock(spec=IWorkflowHumanRepository)
    waits.pending_counts = AsyncMock(return_value={})
    effects = WorkflowRecordEffects(
        Mock(spec=AuthorizedRecordCommands),
        queries,
        record_authorization(),
        waits,
        outputs(),
    )
    actor = uuid4()
    assert asyncio.run(
        effects.execute(
            actor,
            "read",
            {
                "objectKey": "Example",
                "limit": 500,
            },
        )
    ) == {"items": [], "total": 0}
    queries.page.assert_awaited_once()
    now = datetime.now(UTC)
    row = RecordResult("Example", uuid4(), 1, now, now, None, {})
    queries.page = AsyncMock(
        side_effect=[RecordPage((row,) * 100, 500, 1), AccessDeniedError()]
    )
    with pytest.raises(AccessDeniedError):
        asyncio.run(
            effects.execute(actor, "read", {"objectKey": "Example", "limit": 500})
        )


@pytest.mark.parametrize("limit", [0, 501, True])
def test_workflow_read_rejects_invalid_budget(limit: object) -> None:
    with pytest.raises(ValidationError):
        RecordStep.model_validate({"objectKey": "Example", "limit": limit})


def test_workflow_read_preserves_relation_values_for_the_next_typed_step() -> None:
    now = datetime.now(UTC)
    row = RecordResult("Example", uuid4(), 1, now, now, None, {"name": "Example"})
    owner = str(uuid4())
    queries = Mock(spec=AuthorizedRecordQueries)
    queries.get = AsyncMock(return_value=row)
    waits = Mock(spec=IWorkflowHumanRepository)
    waits.pending_counts = AsyncMock(return_value={})
    outputs = Mock()
    outputs.projected = AsyncMock(
        return_value={"id": str(row.id), "values": {"name": "Example", "owner": owner}}
    )
    effects = WorkflowRecordEffects(
        Mock(spec=AuthorizedRecordCommands),
        queries,
        Mock(spec=RecordAuthorization),
        waits,
        outputs,
    )
    result = asyncio.run(
        effects.execute(
            uuid4(), "read", {"objectKey": "Example", "recordId": str(row.id)}
        )
    )
    assert isinstance(result, dict)
    assert result["values"] == {"name": "Example", "owner": owner}


def relation_decision() -> RecordDecision:
    user = ObjectDefinition(
        uuid4(),
        "User",
        "name",
        (
            FieldDefinition(
                uuid4(),
                "name",
                "short_text",
                required=False,
                has_default=False,
                default=None,
            ),
        ),
        "{}",
    )
    definition = ObjectDefinition(
        uuid4(),
        "Example",
        "name",
        (
            FieldDefinition(
                uuid4(),
                "name",
                "short_text",
                required=False,
                has_default=False,
                default=None,
            ),
            FieldDefinition(
                uuid4(),
                "owner",
                "relation",
                required=False,
                has_default=False,
                default=None,
            ),
        ),
        "{}",
        relations=(RelationSpec("owner", "many_to_one", "owner", "User"),),
    )
    return RecordDecision(
        definition,
        PolicyState(0, ()),
        administrator=True,
        graph=RelationGraph((definition, user)),
    )


def test_read_filter_accepts_a_typed_user_identity_from_an_earlier_step() -> None:
    queries = Mock(spec=AuthorizedRecordQueries)
    queries.page = AsyncMock(return_value=RecordPage((), 0, 1))
    authorization = Mock(spec=RecordAuthorization)
    authorization.resolve = AsyncMock(return_value=relation_decision())
    waits = Mock(spec=IWorkflowHumanRepository)
    waits.pending_counts = AsyncMock(return_value={})
    effects = WorkflowRecordEffects(
        Mock(spec=AuthorizedRecordCommands), queries, authorization, waits, outputs()
    )
    user = str(uuid4())
    actor = uuid4()
    asyncio.run(
        effects.execute(
            actor,
            "read",
            {
                "objectKey": "Example",
                "filters": [{"field": "owner", "op": "eq", "value": user}],
            },
        )
    )
    queries.page.assert_awaited_once_with(
        actor,
        "Example",
        RecordQuery(
            limit=100,
            offset=0,
            filters=[
                {
                    "field": "owner",
                    "op": "eq",
                    "value": {"objectKey": "User", "recordId": user},
                }
            ],
            sort_field=None,
            sort_direction="asc",
        ),
    )


def test_workflow_snapshot_hydrates_complete_readable_relation_identity() -> None:
    authorization = Mock(spec=RecordAuthorization)
    authorization.resolve = AsyncMock(return_value=relation_decision())
    relations = Mock(spec=AuthorizedRelationValues)
    user = str(uuid4())
    relations.field_value = AsyncMock(return_value=user)
    projector = WorkflowRecordOutputs(authorization, relations, Mock(spec=RecordReader))
    now = datetime.now(UTC)
    record = RecordResult("Example", uuid4(), 1, now, now, None, {"name": "Visible"})
    payload = asyncio.run(projector.projected(uuid4(), record))
    assert payload["values"] == {"name": "Visible", "owner": user}


def test_denied_relation_does_not_abort_unrelated_scalar_output_or_fabricate_null() -> (
    None
):
    authorization = Mock(spec=RecordAuthorization)
    authorization.resolve = AsyncMock(return_value=relation_decision())
    relations = Mock(spec=AuthorizedRelationValues)
    relations.field_value = AsyncMock(side_effect=AccessDeniedError)
    projector = WorkflowRecordOutputs(authorization, relations, Mock(spec=RecordReader))
    now = datetime.now(UTC)
    record = RecordResult(
        "Example",
        uuid4(),
        1,
        now,
        now,
        None,
        {"name": "Visible", "owner": str(uuid4())},
    )
    payload = asyncio.run(projector.projected(uuid4(), record))
    assert payload["values"] == {"name": "Visible"}
