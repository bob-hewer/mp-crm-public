"""Implicit reopen uses only the current final visit's authoritative predecessor."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.options.queries import OptionQueries
from mp_crm.orm.pipelines import configuration
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.writer import RecordWriter
from tests.test_identity_postgres import run_identity_scenario
from tests.test_pipeline_reopen import legacy_document
from tests.test_pipelines_postgres import OBJECT, revision, setup

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_reopen_uses_actual_preclosure_stage_and_atomic_inputs() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        raw = config.model_dump(mode="json", by_alias=True)
        model = cast("list[dict[str, object]]", raw["pipelines"])[0]
        stages = cast("list[dict[str, object]]", model["stages"])
        work = next(stage for stage in stages if stage["role"] == "normal")
        work["requiredFields"] = ["reason"]
        spare_id = uuid4()
        stages.append(
            {"id": str(spare_id), "key": "spare", "label": "Spare", "role": "normal"}
        )
        updated = PipelineConfiguration.model_validate(raw)
        await service.put(actor, OBJECT, updated, 1)
        pipeline = updated.default
        target = next(stage for stage in pipeline.stages if stage.role == "normal")
        final = next(stage for stage in pipeline.stages if stage.role == "success")
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            OBJECT, {"name": "Reopen", "reason": "Ready"}, actor_id=actor
        )
        row = await writer.update(
            OBJECT, row.id, row.version, {"status": target.key}, actor_id=actor
        )
        row = await writer.update(
            OBJECT, row.id, row.version, {"status": final.key}, actor_id=actor
        )
        row = await writer.update(
            OBJECT, row.id, row.version, {"reason": None}, actor_id=actor
        )
        state = await service.record(actor, OBJECT, row.id)
        assert state["transitions"] == []
        assert state["reopenStageIds"] == [str(pipeline.start.id), str(target.id)]
        options = await (await harness.container.get(OptionQueries)).resolve(
            actor,
            OBJECT,
            "status",
            await revision(harness, actor),
            {},
            row.id,
            row.version,
        )
        assert {
            item["key"] for item in cast("list[dict[str, object]]", options["items"])
        } == {pipeline.start.key, target.key, final.key}
        commands = await harness.container.get(AuthorizedRecordCommands)
        model_revision = await revision(harness, actor)
        with pytest.raises(ValueValidationError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(row.version, model_revision, {"status": "spare"}),
            )
        with pytest.raises(PipelineRequirementsError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(row.version, model_revision, {"status": target.key}),
            )
        reopened = await commands.update(
            actor,
            OBJECT,
            row.id,
            RecordPatch(
                row.version, model_revision, {"status": target.key, "reason": "Repair"}
            ),
        )
        assert reopened.version == row.version + 1
        history = cast(
            "list[dict[str, object]]",
            (await service.record(actor, OBJECT, row.id))["history"],
        )
        assert history[0]["fromStageId"] == str(final.id)
        assert history[0]["toStageId"] == str(target.id)
        assert history[0]["transitionId"] is None
        with pytest.raises(VersionConflictError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(
                    row.version,
                    model_revision,
                    {"status": target.key, "reason": "Repair"},
                ),
            )
        direct_final = await writer.create(
            OBJECT, {"name": "No predecessor"}, actor_id=actor
        )
        direct_final = await writer.update(
            OBJECT,
            direct_final.id,
            direct_final.version,
            {"status": final.key},
            actor_id=actor,
        )
        assert (await service.record(actor, OBJECT, direct_final.id))[
            "reopenStageIds"
        ] == [str(pipeline.start.id)]
        with pytest.raises(ValueValidationError):
            await writer.update(
                OBJECT,
                direct_final.id,
                direct_final.version,
                {"status": target.key, "reason": "Forged"},
                actor_id=actor,
            )

    run_identity_scenario(scenario)


def test_legacy_final_edges_are_normalized_on_read_and_removed_only_by_owner_save() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        raw = config.model_dump(mode="json", by_alias=True)
        raw["pipelines"] = [legacy_document(config.default)]
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(configuration)
                .where(configuration.c.object_key == OBJECT)
                .values(definition=raw)
            )
        first = await service.get(actor, OBJECT)
        assert first["revision"] == 1
        assert (
            first["pipelines"]
            == config.model_dump(mode="json", by_alias=True)["pipelines"]
        )
        async with harness.database.engine.connect() as connection:
            unchanged = await connection.scalar(
                select(configuration.c.definition).where(
                    configuration.c.object_key == OBJECT
                )
            )
            assert unchanged == raw
        await service.put(actor, OBJECT, config, 1)
        saved = await service.get(actor, OBJECT)
        model = cast("list[dict[str, object]]", saved["pipelines"])[0]
        assert (
            model["transitions"]
            == config.model_dump(mode="json", by_alias=True)["pipelines"][0][
                "transitions"
            ]
        )

    run_identity_scenario(scenario)
