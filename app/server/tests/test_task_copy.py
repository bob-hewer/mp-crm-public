"""Repeat drafts preserve placement intent and obey ordinary field permissions."""

import asyncio
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, cast
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.task_board_transitions import TaskBoardTransitions
from mp_crm.core.access.task_copy import task_copy_values
from mp_crm.records.definitions import parse_definition, read_object_resources
from mp_crm.records.models import RecordResult
from mp_crm.records.task_boards import BoardCatalog, BoardDraft, initial_types
from tests.workspace_access_support import crm_policy


def _copy(*denied: Permission) -> tuple[RecordResult, dict[str, object]]:
    path = Path(__file__).parents[2] / "resources/server/metadata/system/objects/Task"
    definition = parse_definition(read_object_resources(path))
    actor = uuid4()
    decision = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission("Task", "read", "all"),
                Permission("Task", "create", "all"),
                *denied,
            ),
        ),
        actor_id=actor,
    )
    now = datetime(2026, 11, 28, tzinfo=UTC)
    record = RecordResult(
        "Task",
        uuid4(),
        1,
        now,
        now,
        None,
        {
            "name": "Repeat in the chosen board",
            "typeId": "meeting",
            "boardId": str(uuid4()),
            "stageId": str(uuid4()),
            "completed": True,
            "completedAt": now,
            "workflowStatus": "completed",
        },
    )
    relations = AsyncMock(spec=AuthorizedRelations)
    relations.field_value.return_value = []
    values = asyncio.run(
        task_copy_values(
            cast("AuthorizedRelations", relations),
            actor,
            decision,
            record,
            frozenset({"completed"}),
        )
    )
    return record, values


def test_repeat_keeps_type_and_board_without_copying_a_terminal_stage() -> None:
    original, values = _copy()
    assert values["name"] == original.values["name"]
    assert values["typeId"] == original.values["typeId"]
    assert values["boardId"] == original.values["boardId"]
    assert "stageId" not in values
    assert "completed" not in values
    assert "completedAt" not in values
    assert "workflowStatus" not in values
    board = BoardDraft(
        id=UUID(str(original.values["boardId"])),
        key="studio",
        name="Studio",
        allowedTypeIds=("meeting",),
    ).build()
    catalog = BoardCatalog(
        revision=1,
        boards=(board,),
        typesRevision=1,
        types=initial_types(),
        canConfigure=True,
    )
    placement = TaskBoardTransitions.creation_placement(catalog, values, None)
    assert placement is not None
    assert placement.board == board.id
    assert placement.task_type == "meeting"
    assert placement.stage == board.default_stage_id


@pytest.mark.parametrize("field", ["typeId", "boardId"])
@pytest.mark.parametrize("action", ["read", "update"])
def test_repeat_does_not_copy_placement_without_field_permission(
    field: str, action: Literal["read", "update"]
) -> None:
    _, values = _copy(Permission("Task", action, "denied", field))
    assert field not in values
    assert values["name"] == "Repeat in the chosen board"
