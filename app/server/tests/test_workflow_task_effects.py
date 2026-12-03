"""A compound task step must collect human choices before changing any record."""

import asyncio
from datetime import UTC, datetime
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from mp_crm.core.workflows.human_models import HumanField, HumanSpec
from mp_crm.core.workflows.record_effects import RecordStep, WorkflowRecordEffects
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.task_effects import WorkflowTaskEffects
from mp_crm.core.workflows.task_moves import WorkflowTaskConflict, WorkflowTaskMoves
from mp_crm.core.workflows.task_rescheduling import (
    Resolution,
    ScheduleConflict,
    WorkflowTaskSchedules,
)
from mp_crm.records.errors import RecordError
from mp_crm.records.models import RecordResult


def scenario() -> tuple[
    WorkflowTaskEffects, Mock, Mock, Mock, RecordStep, RecordResult
]:
    moves = Mock(spec=WorkflowTaskMoves)
    schedules = Mock(spec=WorkflowTaskSchedules)
    effects = Mock(spec=WorkflowRecordEffects)
    now = datetime.now(UTC)
    task = RecordResult("Task", uuid4(), 3, now, now, None, {"name": "Review"})
    step = RecordStep.model_validate(
        {
            "objectKey": "Task",
            "recordId": str(task.id),
            "expectedVersion": 3,
            "timeZone": "Europe/Moscow",
            "taskTransition": {
                "listId": str(uuid4()),
                "boardId": str(uuid4()),
                "stageId": str(uuid4()),
            },
            "values": {
                "startAt": "2027-01-01T09:00:00Z",
                "duration": 3600,
                "assignee": str(uuid4()),
            },
        }
    )
    moves.execute = AsyncMock(return_value=task)
    schedules.prepare = AsyncMock(return_value=Mock())
    schedules.apply = AsyncMock(return_value={"id": str(task.id)})
    outputs = Mock(spec=WorkflowRecordOutputs)
    outputs.projected = AsyncMock(return_value={"id": str(task.id)})
    return (
        WorkflowTaskEffects(moves, schedules, effects, outputs),
        moves,
        schedules,
        effects,
        step,
        task,
    )


def conflict() -> WorkflowTaskConflict:
    return WorkflowTaskConflict(
        HumanSpec(
            title="Choose schedule",
            assigneeId=uuid4(),
            fields=(
                HumanField(
                    key="choice", label="Choice", kind="choice", options=("Keep",)
                ),
            ),
        )
    )


def test_schedule_conflict_never_changes_task_or_board() -> None:
    adapter, moves, schedules, _, step, _ = scenario()
    pending = conflict()
    schedules.prepare.return_value = pending
    assert asyncio.run(adapter.execute(uuid4(), step, {}, "operation")) is pending
    moves.execute.assert_not_awaited()
    schedules.apply.assert_not_awaited()


def test_transition_conflict_is_found_before_schedule_application() -> None:
    adapter, moves, schedules, _, step, _ = scenario()
    pending = conflict()
    moves.execute.return_value = pending
    assert asyncio.run(adapter.execute(uuid4(), step, {}, "operation")) is pending
    schedules.apply.assert_not_awaited()
    assert moves.execute.await_args.kwargs["preview"] is True


def test_schedule_choice_uses_stable_values_and_resolves_pending_legacy_replies() -> (
    None
):
    move = Resolution(key="move", after={})
    start = "2027-01-02T09:00:00Z"
    booking = Resolution(key="moveBooking", after={"startAt": start})
    conflict = ScheduleConflict(
        id=uuid4(), reason="bookingOverlap", choices=[move, booking]
    )
    assert conflict.options() == {"move": move, start: booking}
    assert conflict.resolve_choice("move") == move
    assert conflict.resolve_choice("Перенести интервал") == move
    assert conflict.resolve_choice(start) == booking
    assert conflict.resolve_choice("Unrelated prompt") is None
    assert conflict.option_labels() == {"move": "recordsShiftInterval"}


def test_human_presentation_keys_roundtrip_without_changing_reply_values() -> None:
    legacy = conflict().spec
    assert "titleKey" not in legacy.model_dump(mode="json", by_alias=True)
    assert "labelKey" not in legacy.fields[0].model_dump(mode="json", by_alias=True)
    spec = HumanSpec.model_validate(
        {
            "title": "Legacy caption",
            "titleKey": "workflowScheduleConflictTitle",
            "fields": [
                {
                    "key": "choice",
                    "label": "Legacy field label",
                    "labelKey": "workflowScheduleChooseChange",
                    "kind": "choice",
                    "options": ["move"],
                    "optionLabelKeys": {"move": "recordsShiftInterval"},
                }
            ],
        }
    )
    restored = HumanSpec.model_validate_json(spec.model_dump_json(by_alias=True))
    assert restored == spec
    assert restored.reply("form", {"choice": "move"}) == {"choice": "move"}
    with pytest.raises(RecordError):
        restored.reply("form", {"choice": "Shift interval"})
    assert legacy.reply("form", {"choice": "Keep"}) == {"choice": "Keep"}


def test_combined_change_prepares_then_applies_schedule_and_assignment() -> None:
    adapter, moves, schedules, effects, step, task = scenario()
    timeline: list[str] = []

    async def move(*_args: object, **kwargs: object) -> RecordResult:
        timeline.append("preview" if kwargs.get("preview") else "move")
        return task

    async def apply(*_args: object) -> dict[str, str]:
        timeline.append("schedule")
        return {"id": str(task.id)}

    moves.execute.side_effect = move
    schedules.apply.side_effect = apply
    result = asyncio.run(adapter.execute(uuid4(), step, {}, "operation"))
    assert timeline == ["preview", "schedule", "move"]
    assert isinstance(result, dict)
    assert result["id"] == str(task.id)
    preview, applied = moves.execute.await_args_list
    assert preview.kwargs["expected_version"] == step.expected_version
    assert applied.kwargs["expected_version"] is None
    assert applied.kwargs["time_zone"] == "Europe/Moscow"
    assert applied.args[3] == {"assignee": step.values["assignee"]}
    effects.execute.assert_not_awaited()


def test_a_new_conflict_during_apply_raises_instead_of_committing_partial_wait() -> (
    None
):
    adapter, moves, _, _, step, task = scenario()
    moves.execute.side_effect = [task, conflict()]
    with pytest.raises(RecordError, match="changed after workflow preparation"):
        asyncio.run(adapter.execute(uuid4(), step, {}, "operation"))
