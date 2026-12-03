"""Full relation deltas share labels across the entire visible feed page."""

import asyncio
from datetime import UTC, datetime
from typing import cast
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import pytest

from mp_crm.core.collaboration.conversations import RecordConversations
from mp_crm.core.collaboration.models import FeedEntry, FeedFilter
from mp_crm.core.contracts import TransactionOperation
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.records.definitions import parse_definition


@pytest.mark.parametrize("size", [101, 1000])
def test_feed_preserves_large_changes_and_resolves_each_object_once(size: int) -> None:
    actor = uuid4()
    ids = tuple(UUID(int=index + 1) for index in range(size))
    refs: list[dict[str, object]] = [
        {"objectKey": "Task", "id": str(identity)} for identity in ids
    ]
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Project",
            "titleField": "name",
            "feedEnabled": True,
            "fields": {
                "name": {"type": "short_text"},
                "items": {"type": "relation_many", "showInFeed": True},
            },
        }
    )
    field_id = definition.field("items").id
    change: dict[str, object] = {
        "fieldId": str(field_id),
        "fieldType": "relation_many",
        "before": refs[:-1],
        "after": refs,
    }
    queries = MagicMock()
    queries.labels_by_ids = AsyncMock(
        return_value=[{"id": str(identity), "label": str(identity)} for identity in ids]
    )
    authorization = MagicMock()
    authorization.resolve = AsyncMock(return_value=MagicMock())
    decision = MagicMock()
    decision.definition = definition
    authorization.resolve.return_value = decision
    repository = MagicMock()
    repository.feed = AsyncMock(
        return_value=[
            FeedEntry(
                index, datetime.now(UTC), None, "record.update", {"items": change}
            )
            for index in range(50)
        ]
    )

    async def execute[T](
        operation: TransactionOperation[T], *, read: bool = False
    ) -> T:
        assert read
        return await operation()

    uow = MagicMock(execute=AsyncMock(side_effect=execute))
    scope = MagicMock(require=AsyncMock())
    owner = RecordConversations(
        uow, authorization, scope, repository, queries, MagicMock()
    )

    async def scenario() -> None:
        result = await owner.feed(actor, "Project", uuid4(), FeedFilter())
        queries.labels_by_ids.assert_awaited_once_with(actor, "Task", ids)
        entries = cast("list[dict[str, object]]", result["items"])
        for entry in entries:
            changes = cast("dict[str, dict[str, object]]", entry["changes"])
            before, after = changes["items"]["before"], changes["items"]["after"]
            assert is_object_array(before)
            assert is_object_array(after)
            assert len(before) == size - 1
            assert len(after) == size

    asyncio.run(scenario())
