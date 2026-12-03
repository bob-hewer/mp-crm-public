"""Scheduling captions follow configured roles, not coincident field names."""

import asyncio
from copy import deepcopy
from typing import cast
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.projection import project_translations
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.records.crm_task_root import with_calendar_deadline, with_root_schedule
from mp_crm.records.definitions import parse_definition
from tests.test_identity_unit import DirectUnitOfWork
from tests.value_assertions import nested_value
from tests.workspace_access_support import crm_policy


def _source() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "Project",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "scheduleStart": {"type": "datetime"},
            "scheduleDeadline": {"type": "datetime"},
        },
        "ui": {"tasksEnabled": True},
    }


def _decision(source: dict[str, object], *hidden: str) -> RecordDecision:
    return RecordDecision(
        parse_definition(source),
        crm_policy(
            1,
            (
                Permission("Project", "read", "all"),
                *(Permission("Project", "read", "denied", key) for key in hidden),
            ),
        ),
    )


def _metadata(source: dict[str, object], *hidden: str) -> dict[str, object]:
    return AuthorizedMetadata.project(_decision(source, *hidden))


@pytest.mark.parametrize("reloaded", [False, True])
def test_generated_field_defaults_work_for_new_and_existing_sources(
    *, reloaded: bool
) -> None:
    source = with_root_schedule(_source())
    if reloaded:
        # Existing installed definitions have no labels in their stored field sources.
        source = with_root_schedule(source)
    before = deepcopy(source)
    result = project_translations({}, "ru", [_metadata(source)])
    assert result["entities"] == {
        "Project": {
            "fields": {},
            "fieldLabelKeys": {
                "scheduleStart2": "scheduleStart",
                "scheduleEnd": "scheduleEnd",
                "scheduleDeadline2": "scheduleDeadline",
                "scheduleDuration": "scheduleDuration",
                "scheduleAllDay": "scheduleAllDay",
            },
        }
    }
    assert source == before


def test_calendar_roles_supply_defaults_without_renaming_unmapped_fields() -> None:
    source = _source()
    fields = cast("dict[str, object]", source["fields"])
    fields.update(
        scheduleEnd={"type": "datetime"},
        scheduleDuration={"type": "duration"},
        scheduleAllDay={"type": "boolean"},
    )
    source["ui"] = {
        "recordViews": {
            "calendar": {
                "enabled": True,
                "startField": "scheduleStart",
                "endField": "scheduleEnd",
                "durationField": "scheduleDuration",
                "allDayField": "scheduleAllDay",
            }
        }
    }
    source = with_calendar_deadline(source)
    result = project_translations({}, "en", [_metadata(source)])
    assert result["entities"] == {
        "Project": {
            "fields": {},
            "fieldLabelKeys": {
                "scheduleStart": "scheduleStart",
                "scheduleEnd": "scheduleEnd",
                "scheduleDuration": "scheduleDuration",
                "scheduleAllDay": "scheduleAllDay",
                "scheduleDeadline2": "scheduleDeadline",
            },
        }
    }
    plain = project_translations({}, "en", [_metadata(_source())])
    assert plain["entities"] == {}


def test_mixed_legacy_calendar_keeps_authored_labels_and_defaults_new_drivers() -> None:
    source = _source()
    fields = cast("dict[str, object]", source["fields"])
    fields.update(starts={"type": "datetime"}, ends={"type": "datetime"})
    source["ui"] = {
        "tasksEnabled": True,
        "recordViews": {
            "calendar": {"enabled": True, "startField": "starts", "endField": "ends"}
        },
    }
    source = with_root_schedule(source)
    assert nested_value(source, "ui", "schedule", "managed") is False
    result = project_translations(
        {
            "en": {
                "common": {},
                "entities": {"Project": {"fields": {"starts": "Kickoff"}}},
            }
        },
        "en",
        [_metadata(source)],
    )
    assert result["entities"] == {
        "Project": {
            "fields": {"starts": "Kickoff"},
            "fieldLabelKeys": {
                "starts": "scheduleStart",
                "ends": "scheduleEnd",
                "scheduleDeadline2": "scheduleDeadline",
                "scheduleDuration": "scheduleDuration",
                "scheduleAllDay": "scheduleAllDay",
            },
        }
    }


def test_generated_defaults_preserve_authored_labels_and_locale_fallback() -> None:
    source = with_root_schedule(_source())
    translations: dict[str, object] = {
        "en": {
            "common": {"ui.scheduleEnd": "Finish"},
            "entities": {
                "Project": {
                    "singular": "Project",
                    "fields": {
                        "scheduleStart2": "Kickoff",
                        "scheduleDeadline": "A user field",
                        "scheduleDeadline2": "Delivery target",
                    },
                }
            },
        }
    }
    before = deepcopy(translations)
    result = project_translations(translations, "de", [_metadata(source)])
    assert result["locale"] == "en"
    assert result["common"] == {"ui.scheduleEnd": "Finish"}
    assert nested_value(result, "entities", "Project", "singular") == "Project"
    assert nested_value(result, "entities", "Project", "fields") == {
        "scheduleStart2": "Kickoff",
        "scheduleDeadline": "A user field",
        "scheduleDeadline2": "Delivery target",
    }
    projected = cast("dict[str, object]", nested_value(result, "entities", "Project"))
    assert projected.get("fieldLabelKeys") == {
        "scheduleStart2": "scheduleStart",
        "scheduleEnd": "scheduleEnd",
        "scheduleDeadline2": "scheduleDeadline",
        "scheduleDuration": "scheduleDuration",
        "scheduleAllDay": "scheduleAllDay",
    }
    assert translations == before


def test_generated_label_keys_do_not_reveal_denied_fields() -> None:
    source = with_root_schedule(_source())
    result = project_translations(
        {}, "ru", [_metadata(source, "scheduleStart2", "scheduleDeadline2")]
    )
    assert result["entities"] == {
        "Project": {
            "fields": {},
            "fieldLabelKeys": {
                "scheduleEnd": "scheduleEnd",
                "scheduleDuration": "scheduleDuration",
                "scheduleAllDay": "scheduleAllDay",
            },
        }
    }
    assert "scheduleStart2" not in str(result)
    assert "scheduleDeadline2" not in str(result)


def test_narrow_translation_projection_keeps_acl_filtered_defaults() -> None:
    decision = _decision(with_root_schedule(_source()), "scheduleStart2")
    authorization = Mock(spec=RecordAuthorization)
    authorization.resolve = AsyncMock(return_value=decision)
    metadata = AuthorizedMetadata(
        DirectUnitOfWork(),
        cast("RecordAuthorization", authorization),
        cast("IAccessRepository", Mock(spec=IAccessRepository)),
        cast("LayoutQueries", Mock(spec=LayoutQueries)),
    )
    narrow = asyncio.run(metadata.get(uuid4(), "Project", projection="field_keys"))
    projected = project_translations({}, "ru", [narrow])
    assert projected["entities"] == {
        "Project": {
            "fields": {},
            "fieldLabelKeys": {
                "scheduleEnd": "scheduleEnd",
                "scheduleDeadline2": "scheduleDeadline",
                "scheduleDuration": "scheduleDuration",
                "scheduleAllDay": "scheduleAllDay",
            },
        }
    }
    assert projected == project_translations(
        {}, "ru", [AuthorizedMetadata.project(decision)]
    )
    assert "valuesSchemas" not in narrow
