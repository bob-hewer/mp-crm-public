"""The pipeline model is a canonical create-only field, including existing installs."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.pipelines import administration, metadata
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.test_identity_postgres import run_identity_scenario
from tests.test_pipelines_postgres import OBJECT, revision, setup

if TYPE_CHECKING:
    from mp_crm.pipelines.models import PipelineConfiguration
    from mp_crm.records.models import ObjectDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SAVED_REVISION = 2


def test_model_can_be_selected_at_create_and_is_denied_on_update() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        assert (
            definition.field(config.pipeline_field).editability
            == "read_only_after_create"
        )
        second = metadata.default_pipeline(definition, config.status_field).model_copy(
            update={"key": "second", "name": "Second model", "is_default": False}
        )
        config = config.model_copy(update={"pipelines": (*config.pipelines, second)})
        await service.put(actor, OBJECT, config, 1)
        commands = await harness.container.get(AuthorizedRecordCommands)
        created = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor),
                {"name": "Chosen model", "pipeline": str(second.id)},
            ),
        )
        assert created.values["pipeline"] == str(second.id)
        with pytest.raises(AccessDeniedError):
            await commands.update(
                actor,
                OBJECT,
                created.id,
                RecordPatch(
                    created.version,
                    created.model_revision,
                    {"pipeline": str(config.default.id)},
                ),
            )
        writer = await harness.container.get(RecordWriter)
        with pytest.raises(ValueValidationError, match="read-only after creation"):
            await writer.update(
                OBJECT,
                created.id,
                created.version,
                {"pipeline": str(config.default.id)},
                actor_id=actor,
            )
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, created.id
        )
        assert current.version == created.version
        assert current.values["pipeline"] == str(second.id)

    run_identity_scenario(scenario)


def test_existing_pipeline_installs_and_normal_save_projects_create_only_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = metadata.project_definition

    def previous_projection(
        definition: ObjectDefinition, config: PipelineConfiguration
    ) -> dict[str, object]:
        document = project(definition, config)
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        fields[config.pipeline_field].pop("editability", None)
        return document

    async def scenario(harness: IdentityHarness) -> None:
        with monkeypatch.context() as previous:
            previous.setattr(metadata, "project_definition", previous_projection)
            previous.setattr(administration, "project_definition", previous_projection)
            actor, service, config = await setup(harness)
        await harness.install_runtime()
        assert (await service.get(actor, OBJECT))["revision"] == 1
        # Save a real owner change; repairing only the metadata projection need
        # not advance an otherwise unchanged pipeline configuration revision.
        config = config.model_copy(
            update={
                "pipelines": tuple(
                    model.model_copy(update={"name": f"{model.name} updated"})
                    for model in config.pipelines
                )
            }
        )
        saved = await service.put(actor, OBJECT, config, 1)
        assert saved["revision"] == SAVED_REVISION
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        assert (
            definition.field(config.pipeline_field).editability
            == "read_only_after_create"
        )
        assert (await service.get(actor, OBJECT))["revision"] == SAVED_REVISION

    run_identity_scenario(scenario)
