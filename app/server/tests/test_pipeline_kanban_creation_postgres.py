"""Kanban creation respects pipeline starts without changing generic enum policy."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.metadata import default_pipeline
from mp_crm.pipelines.models import ColumnPosition, PipelineConfiguration, Stage
from mp_crm.presentation.kanban_commands import KanbanCommands
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.registry import Registry
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_pipelines import document
from tests.test_pipelines_postgres import OBJECT, revision

if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OPTIONS = ("new", "in_progress", "completed", "cancelled")


async def setup(
    harness: IdentityHarness,
    *,
    driver: str = "status",
    create_in: tuple[str, ...] = (),
    pipeline_enabled: bool = True,
    columns: tuple[str, ...] | None = None,
) -> tuple[UUID, PipelineConfiguration]:
    actor = await harness.bootstrap()
    source = document()
    fields = cast("dict[str, object]", source["fields"])
    fields["status"] = {"type": "enum", "config": {"options": list(OPTIONS)}}
    fields["bucket"] = {"type": "enum", "config": {"options": ["low", "high"]}}
    source["ui"] = {
        "recordViews": {
            "kanban": {
                "enabled": True,
                "statusField": driver,
                "createInOptions": list(create_in),
                **({"columnOptions": list(columns)} if columns is not None else {}),
            }
        }
    }
    await apply_test_definitions(harness, [source])
    config = PipelineConfiguration()
    if pipeline_enabled:
        pipelines = await harness.container.get(PipelineAdministration)
        activated = await pipelines.activate(actor.id, OBJECT, "status")
        config = PipelineConfiguration.model_validate(
            {key: value for key, value in activated.items() if key != "revision"}
        )
    return actor.id, config


async def creation_keys(harness: IdentityHarness, actor: UUID) -> set[str]:
    queries = await harness.container.get(KanbanQueries)
    board = await queries.columns(actor, OBJECT)
    return {
        str(column["optionKey"])
        for column in cast("list[dict[str, object]]", board["columns"])
        if column["canCreate"]
    }


def test_kanban_layout_selects_and_orders_columns_independently_of_transitions() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        order = ("completed", "new", "in_progress")
        actor, config = await setup(harness, columns=order)
        queries = await harness.container.get(KanbanQueries)
        columns = cast(
            "list[dict[str, object]]", (await queries.columns(actor, OBJECT))["columns"]
        )
        assert tuple(column["optionKey"] for column in columns) == order
        assert config.default.start.key == "new"
        assert any(stage.key == "cancelled" for stage in config.default.stages)

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("position", "order"),
    [
        (None, ["completed", "new", "demo"]),
        (ColumnPosition(anchor="completed", side="left"), ["demo", "completed", "new"]),
        (
            ColumnPosition(anchor="completed", side="right"),
            ["completed", "demo", "new"],
        ),
    ],
)
def test_add_stage_and_column_publishes_together_and_preserves_column_order(
    position: ColumnPosition | None, order: list[str]
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, config = await setup(harness, columns=("completed", "new"))
        service = await harness.container.get(PipelineAdministration)
        model = config.default
        stage = Stage(key="demo", label="Demo", order=len(model.stages))
        updated = config.model_copy(
            update={
                "pipelines": (
                    model.model_copy(update={"stages": (*model.stages, stage)}),
                )
            }
        )
        with pytest.raises(ValueValidationError):
            await service.put(actor, OBJECT, updated, 1, show_column="unknown")
        assert (await service.settings(actor, OBJECT))["revision"] == 1
        with pytest.raises(ValueValidationError):
            await service.put(
                actor,
                OBJECT,
                updated,
                1,
                show_column=stage.key,
                column_position=ColumnPosition(anchor="missing", side="right"),
            )
        await service.put(
            actor, OBJECT, updated, 1, show_column=stage.key, column_position=position
        )
        board = await (await harness.container.get(KanbanQueries)).columns(
            actor, OBJECT
        )
        columns = cast("list[dict[str, object]]", board["columns"])
        assert [column["optionKey"] for column in columns] == order
        saved = await service.settings(actor, OBJECT)
        model_after = PipelineConfiguration.model_validate(
            {k: v for k, v in saved.items() if k != "revision"}
        ).default
        assert model_after.transitions == model.transitions

    run_identity_scenario(scenario)


@pytest.mark.parametrize("pipeline_enabled", [False, True])
def test_empty_creation_policy_is_all_for_enum_and_start_only_for_pipeline(
    *, pipeline_enabled: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, config = await setup(harness, pipeline_enabled=pipeline_enabled)
        expected = {config.default.start.key} if pipeline_enabled else set(OPTIONS)
        assert await creation_keys(harness, actor) == expected
        commands = await harness.container.get(KanbanCommands)
        create = RecordCreate(await revision(harness, actor), {"name": "From column"})
        if pipeline_enabled:
            with pytest.raises(ValueValidationError, match="not enabled"):
                await commands.create(actor, OBJECT, "in_progress", create)
        else:
            created = await commands.create(actor, OBJECT, "in_progress", create)
            assert created.values["status"] == "in_progress"

    run_identity_scenario(scenario)


def test_configured_nonstart_column_has_no_creation_and_rejects_command() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness, create_in=("in_progress",))
        assert await creation_keys(harness, actor) == set()
        commands = await harness.container.get(KanbanCommands)
        for option in ("new", "in_progress"):
            with pytest.raises(ValueValidationError, match="not enabled"):
                await commands.create(
                    actor,
                    OBJECT,
                    option,
                    RecordCreate(await revision(harness, actor), {"name": "Rejected"}),
                )
        board = await (await harness.container.get(KanbanQueries)).columns(
            actor, OBJECT
        )
        assert all(
            column["count"] == 0
            for column in cast("list[dict[str, object]]", board["columns"])
        )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("create_in", [(), ("high",)])
def test_unrelated_enum_driver_keeps_its_creation_policy(
    create_in: tuple[str, ...],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, config = await setup(harness, driver="bucket", create_in=create_in)
        assert await creation_keys(harness, actor) == (
            set(create_in) or {"low", "high"}
        )
        created = await (await harness.container.get(KanbanCommands)).create(
            actor,
            OBJECT,
            "high",
            RecordCreate(await revision(harness, actor), {"name": "Other enum"}),
        )
        assert created.values["bucket"] == "high"
        assert created.values["status"] == config.default.start.key

    run_identity_scenario(scenario)


def test_alternate_start_is_creatable_but_inactive_model_start_is_not() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, config = await setup(harness)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        models = [config.default]
        for key, active in (("alternate", True), ("inactive", False)):
            model = default_pipeline(definition, "status").model_copy(
                update={"key": key, "active": active, "is_default": False}
            )
            model = model.model_copy(
                update={
                    "stages": tuple(
                        stage.model_copy(update={"key": key + "_new"})
                        if stage.role == "start"
                        else stage
                        for stage in model.stages
                    )
                }
            )
            models.append(model)
        config = config.model_copy(update={"pipelines": tuple(models)})
        await (await harness.container.get(PipelineAdministration)).put(
            actor, OBJECT, config, 1
        )
        assert await creation_keys(harness, actor) == {"new", "alternate_new"}
        commands = await harness.container.get(KanbanCommands)
        created = await commands.create(
            actor,
            OBJECT,
            "alternate_new",
            RecordCreate(
                await revision(harness, actor),
                {"name": "Alternate model", "pipeline": str(models[1].id)},
            ),
        )
        assert created.values["pipeline"] == str(models[1].id)
        assert created.values["status"] == "alternate_new"
        inferred = await commands.create(
            actor,
            OBJECT,
            "alternate_new",
            RecordCreate(await revision(harness, actor), {"name": "Inferred model"}),
        )
        assert inferred.values["pipeline"] == str(models[1].id)
        assert inferred.values["status"] == "alternate_new"
        with pytest.raises(ValueValidationError, match="not enabled"):
            await commands.create(
                actor,
                OBJECT,
                "inactive_new",
                RecordCreate(
                    await revision(harness, actor),
                    {"name": "Inactive model", "pipeline": str(models[2].id)},
                ),
            )

    run_identity_scenario(scenario)
