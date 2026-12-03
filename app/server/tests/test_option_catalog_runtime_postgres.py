"""Shared-source history and pipeline projection use real atomic publications."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.custom_options import CustomOptionCommands
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.options.models import managed_catalog_identity, managed_item_identity
from mp_crm.options.queries import OptionQueries
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.test_available_options_postgres import effects, revision
from tests.test_identity_postgres import run_identity_scenario
from tests.test_pipelines_postgres import OBJECT, setup

if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CATALOG_OBJECT = "OptionExample"


async def publish(
    harness: IdentityHarness, actor: UUID, document: dict[str, object]
) -> ConfigurationBundle:
    repository = await harness.container.get(IConfigurationRepository)
    bundle = ConfigurationBundle.parse(document)

    async def operation() -> None:
        current = await repository.export()
        await repository.preview(bundle, frozenset())
        await repository.activate(bundle, current.digest, actor, frozenset())

    await (await harness.container.get(IUnitOfWork)).execute(operation)
    return bundle


async def exported(harness: IdentityHarness) -> ConfigurationBundle:
    return await (await harness.container.get(IUnitOfWork)).execute(
        (await harness.container.get(IConfigurationRepository)).export, read=True
    )


def test_shared_catalog_inactive_history_new_assignments_and_free_suggestions() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        catalog_id = uuid4()
        payload = (await exported(harness)).payload()
        payload["catalogs"] = [
            {
                "id": str(catalog_id),
                "key": "runtime_options",
                "label": "Runtime options",
                "items": [
                    {
                        "id": str(uuid4()),
                        "key": key,
                        "label": label,
                        "order": order,
                        "active": True,
                    }
                    for order, (key, label) in enumerate(
                        (("a", "Alpha"), ("b", "Beta"))
                    )
                ],
            }
        ]
        binding = {"optionSource": {"kind": "catalog", "catalogId": str(catalog_id)}}
        cast("list[object]", payload["entities"]).append(
            {
                "formatVersion": 2,
                "key": CATALOG_OBJECT,
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text", "required": True},
                    "choice": {"type": "enum", "config": deepcopy(binding)},
                    "choices": {"type": "multi_enum", "config": deepcopy(binding)},
                    "text": {"type": "short_text", "config": deepcopy(binding)},
                    "texts": {"type": "string_array", "config": deepcopy(binding)},
                },
            }
        )
        bundle = await publish(harness, actor.id, payload)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            CATALOG_OBJECT,
            {
                "name": "Historical",
                "choice": "a",
                "choices": ["a"],
                "text": "Alpha",
                "texts": ["Free text"],
            },
            actor_id=actor.id,
        )
        queries = await harness.container.get(OptionQueries)
        before = await queries.resolve(
            actor.id,
            CATALOG_OBJECT,
            "choice",
            await revision(harness, actor.id),
            {},
            row.id,
            row.version,
        )
        changed = bundle.payload()
        catalog = cast("list[dict[str, object]]", changed["catalogs"])[0]
        items = cast("list[dict[str, object]]", catalog["items"])
        items[0].update(active=False, label="Historical Alpha", order=-5)
        await publish(harness, actor.id, changed)
        stamp = await revision(harness, actor.id)
        resolved = await queries.resolve(
            actor.id, CATALOG_OBJECT, "choice", stamp, {}, row.id, row.version
        )
        assert before["sourceRevision"] != resolved["sourceRevision"]
        assert [
            item["key"] for item in cast("list[dict[str, object]]", resolved["items"])
        ] == ["b"]
        selected = cast("list[dict[str, object]]", resolved["selected"])[0]
        assert selected["key"] == "a"
        assert selected["label"] == "Historical Alpha"
        assert selected["selectable"] is False
        retained = await writer.update(
            CATALOG_OBJECT,
            row.id,
            row.version,
            {
                "choice": "a",
                "choices": ["a", "b"],
                "text": "Arbitrary value",
                "texts": ["Alpha", "Other"],
            },
            actor_id=actor.id,
        )
        assert retained.values["text"] == "Arbitrary value"
        assert retained.values["texts"] == ("Alpha", "Other")
        cleared = await writer.update(
            CATALOG_OBJECT,
            row.id,
            retained.version,
            {"choice": None, "choices": ["b"]},
            actor_id=actor.id,
        )
        initial_effects = await effects(harness)
        with pytest.raises(OptionUnavailableError):
            await writer.update(
                CATALOG_OBJECT,
                row.id,
                cleared.version,
                {"choice": "a", "name": "Rejected"},
                actor_id=actor.id,
            )
        assert await effects(harness) == initial_effects
        historical_filter = await queries.resolve(
            actor.id, CATALOG_OBJECT, "choice", stamp, {}, purpose="filter"
        )
        assert {
            item["key"]
            for item in cast("list[dict[str, object]]", historical_filter["items"])
        } == {"a", "b"}
        suggestions = await queries.resolve(
            actor.id,
            CATALOG_OBJECT,
            "texts",
            stamp,
            {},
            row.id,
            cleared.version,
            "suggest",
        )
        assert [
            item["label"]
            for item in cast("list[dict[str, object]]", suggestions["items"])
        ] == ["Beta"]
        with pytest.raises(ValueValidationError, match="disabled"):
            await (await harness.container.get(CustomOptionCommands)).append(
                actor.id, CATALOG_OBJECT, "choice", stamp, "New shared"
            )

    run_identity_scenario(scenario)


def test_pipeline_catalog_stable_ids_and_owner_guard_survive_ordinary_publication() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(OBJECT, {"name": "Stage"}, actor_id=actor)
        bundle = await exported(harness)
        identity = managed_catalog_identity(OBJECT, config.status_field)
        catalog = next(item for item in bundle.catalogs if item.id == identity)
        assert catalog.owner is not None
        assert catalog.owner.object_key == OBJECT
        assert {item.id for item in catalog.items} == {
            managed_item_identity(identity, stage.key)
            for stage in config.default.stages
        }
        assert not (
            {stage.id for stage in config.default.stages}
            & {item.id for item in catalog.items}
        )
        old_ids = {item.key: item.id for item in catalog.items}
        model = config.default.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"label": "Renamed", "order": 8})
                    if stage.role == "start"
                    else stage
                    for stage in config.default.stages
                )
            }
        )
        await service.put(
            actor, OBJECT, config.model_copy(update={"pipelines": (model,)}), 1
        )
        renamed = await exported(harness)
        current_catalog = next(item for item in renamed.catalogs if item.id == identity)
        assert {item.key: item.id for item in current_catalog.items} == old_ids
        assert (
            next(
                item for item in current_catalog.items if item.key == model.start.key
            ).label
            == "Renamed"
        )
        state = await service.record(actor, OBJECT, row.id)
        assert len(cast("list[object]", state["history"])) == 1
        forged = renamed.payload()
        target = next(
            item
            for item in cast("list[dict[str, object]]", forged["catalogs"])
            if item["id"] == str(identity)
        )
        cast("list[dict[str, object]]", target["items"])[0]["label"] = "Bypass owner"
        with pytest.raises((DefinitionError, ValueValidationError)):
            await publish(harness, actor, forged)
        ordinary = renamed.payload()
        entity = next(
            item
            for item in cast("list[dict[str, object]]", ordinary["entities"])
            if item["key"] == OBJECT
        )
        cast("dict[str, object]", entity["fields"])["memo"] = {"type": "short_text"}
        await publish(harness, actor, ordinary)
        async with harness.database.engine.connect() as connection:
            applied = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
            assert applied.field("status").option_source is not None
        persisted = await (await harness.container.get(RecordReader)).get(
            OBJECT, row.id
        )
        assert persisted.values["status"] == model.start.key
        assert persisted.version == row.version

    run_identity_scenario(scenario)


def test_legacy_inline_managed_field_cannot_import_without_pipeline_owner() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        payload = (await exported(harness)).payload()
        cast("list[object]", payload["entities"]).append(
            {
                "formatVersion": 2,
                "key": "OrphanPipeline",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text", "required": True},
                    "status": {
                        "type": "enum",
                        "required": True,
                        "defaultValue": "new",
                        "config": {
                            "options": ["new", "done"],
                            "pipelineRole": "status",
                        },
                    },
                },
            }
        )
        with pytest.raises(DefinitionError, match="existing pipeline configuration"):
            await publish(harness, actor.id, payload)

    run_identity_scenario(scenario)
