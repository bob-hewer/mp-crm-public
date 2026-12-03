"""Verify factory and authored task-type names at the settings boundary."""

from typing import cast

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.records.task_boards import BoardChange, TaskTypeChange
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario


@pytest.mark.integration
def test_default_task_type_names_use_actor_wording_until_first_authored_save() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        actor = (await harness.bootstrap()).id
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)
        model = await uow.execute(
            lambda: authorization.resolve(actor, "TaskList"), read=True
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        owner = await commands.create(
            actor, "TaskList", RecordCreate(model.model_revision, {"name": "Planning"})
        )
        settings = await harness.container.get(TaskBoardSettings)
        preferences = await harness.container.get(UserPreferences)
        initial = await settings.get(actor, owner.id)
        assert initial.types_revision == 0
        assert (
            next(item.name for item in initial.types if item.id == "meeting")
            == "Встреча"
        )

        configuration = await harness.container.get(ConfigurationAdministration)
        bundle = cast(
            "dict[str, object]", (await configuration.export(actor))["bundle"]
        )
        dictionary = cast("dict[str, dict[str, object]]", bundle["translations"])
        english = dictionary.setdefault("en", {"common": {}, "entities": {}})
        cast("dict[str, str]", english["common"])["ui.taskTypeMeeting"] = (
            "Client meeting"
        )
        plan = await configuration.preview(actor, bundle)
        await configuration.publish(
            actor,
            bundle,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )

        current = await preferences.get(actor)
        english_preferences = await preferences.replace(
            actor, current.version, {"language": "en"}
        )
        localized = await settings.get(actor, owner.id)
        assert localized.types_revision == 0
        assert {item.id: item.name for item in localized.types} == {
            "task": "Task",
            "event": "Event",
            "meeting": "Client meeting",
            "call": "Call",
            "milestone": "Milestone",
        }
        returned = await settings.save(
            actor, owner.id, BoardChange(expectedRevision=0, boards=())
        )
        assert returned.types == localized.types

        saved = await settings.save_type(
            actor,
            "review",
            TaskTypeChange(expectedRevision=0, name="Review", copyFrom="meeting"),
        )
        persisted = {item.id: item for item in saved.types}
        assert persisted["review"].resource_modes == persisted["meeting"].resource_modes
        assert persisted["meeting"].name == "Client meeting"
        await preferences.replace(
            actor, english_preferences.version, {"language": "ru"}
        )
        reread = await settings.get(actor, owner.id)
        assert reread.types_revision == 1
        assert reread.types == saved.types

    run_identity_scenario(scenario, timeout=60)
