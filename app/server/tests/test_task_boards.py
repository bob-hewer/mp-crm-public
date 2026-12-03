"""Task board graph and type settings use stable, independent identities."""

from uuid import uuid4

import pytest

from mp_crm.records.errors import ValueValidationError
from mp_crm.records.task_boards import (
    BoardDraft,
    ResourceModes,
    TaskTypeChange,
    initial_types,
)


def test_new_boards_have_independent_graphs_and_valid_entry_rules() -> None:
    draft = BoardDraft(
        id=uuid4(), key="studio", name="Studio", allowedTypeIds=("meeting",)
    )
    first, second = draft.build(), draft.build()
    default_duration = 30
    custom_duration = 75
    assert first.calendar_duration_minutes == default_duration
    assert (
        draft.model_copy(update={"calendar_duration_minutes": custom_duration})
        .build()
        .calendar_duration_minutes
        == custom_duration
    )
    assert first.start.id == first.default_stage_id
    assert first.start.id != second.start.id
    localized = draft.build(lambda key: "Custom: " + key)
    assert localized.start.label == "Custom: pipelinesStageNew"
    assert localized.name == "Studio"
    with pytest.raises(ValueValidationError, match="entry"):
        draft.model_copy(update={"default_stage_id": uuid4()}).build()


def test_copy_freezes_resource_settings() -> None:
    types = initial_types()
    copied = TaskTypeChange(
        expectedRevision=0, name="Review", copyFrom="meeting"
    ).apply("review", types)
    old_modes = next(item.resource_modes for item in copied if item.id == "review")
    changed = TaskTypeChange(
        expectedRevision=1, name="Meeting", resourceModes=ResourceModes()
    ).apply("meeting", copied)
    assert (
        next(item.resource_modes for item in changed if item.id == "meeting")
        != old_modes
    )
    assert (
        next(item.resource_modes for item in changed if item.id == "review")
        == old_modes
    )
