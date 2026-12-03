"""Deferred PostgreSQL acceptance: layouts, atomic rank commands and preferences."""

from __future__ import annotations

import asyncio
import json
from decimal import Decimal
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import func, select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.presentation.schema import PresentationSchema
from mp_crm.orm.presentation.tables import layouts as layout_table
from mp_crm.orm.presentation.tables import (
    positions,
    preferences,
)
from mp_crm.presentation.calendar_commands import CalendarCommands
from mp_crm.presentation.calendar_queries import CalendarQueries
from mp_crm.presentation.card_layouts import CARD_LAYOUT_FORMAT_VERSION
from mp_crm.presentation.kanban_commands import KanbanCommands
from mp_crm.presentation.kanban_order import Placement
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.presentation.requests import (
    CalendarChange,
    CalendarQuery,
    KanbanMove,
    KanbanPageQuery,
)
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError, VersionConflictError
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table
from tests.presentation_support import ENTITY, apply, create, document, layout
from tests.replay_support import replay_key
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.value_assertions import (
    array_value,
    date_value,
    integer_value,
    nested_value,
    object_items,
)

HIDDEN_FIELD_VALUE = "retained"


if TYPE_CHECKING:
    from pathlib import Path


if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


class DeliberateRollbackError(RuntimeError):
    "Fail a composed command after its side effects, then inspect independent state."


def test_layout_publication_is_idempotent_and_survives_another_connection() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        queries = await harness.container.get(LayoutQueries)
        first = await queries.get(admin.id, ENTITY, "list")
        await apply(harness, layouts=(layout(),))
        assert await queries.get(admin.id, ENTITY, "list") == first
        async with harness.database.engine.connect() as connection:
            rows = (
                (await connection.execute(select(layout_table.c.source_json)))
                .scalars()
                .all()
            )
            assert len(rows) == 1
            assert json.loads(rows[0])["entity"] == ENTITY
        # Do not derive a result from the source file used during publication.
        assert nested_value(first, "blocks", 0, "rows", 0, "columns", 0, "fields") == [
            "name",
            "status",
            "amount",
            "secret",
        ]

    run_identity_scenario(scenario)


def test_field_archive_and_layout_replacement_share_one_transaction() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        row = await create(harness, admin.id, "Keep data", secret=HIDDEN_FIELD_VALUE)
        candidate = document()
        fields = cast("dict[str, dict[str, object]]", candidate["fields"])
        fields["secret"]["archived"] = True
        with pytest.raises(RecordError):
            # An explicit empty layout set now resets layouts. Keep the invalid
            # field reference explicit to verify publication rolls back.
            await apply(harness, candidate, (layout(),))
        reader = await harness.container.get(RecordReader)
        assert (await reader.get(ENTITY, row.id)).values["secret"] == HIDDEN_FIELD_VALUE
        await apply(harness, candidate, (layout(("name", "status", "amount")),))
        assert "secret" not in (await reader.get(ENTITY, row.id)).values
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            definition = await registry.get(connection, ENTITY)
            assert (
                await connection.scalar(select(record_table(definition).c.secret))
                == HIDDEN_FIELD_VALUE
            )
        restored = document()
        await apply(harness, restored, (layout(),))
        assert (await reader.get(ENTITY, row.id)).values["secret"] == HIDDEN_FIELD_VALUE

    run_identity_scenario(scenario)


def test_stale_layout_revision_rejects_whole_schema_change() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        service = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            preview = await service.preview_definitions(
                connection,
                [parse_definition(document())],
                layout_sources=(layout(("name",)),),
            )
        await apply(harness, layouts=(layout(("name", "status")),))
        changed = document()
        cast("dict[str, object]", changed["fields"])["newField"] = {
            "type": "short_text"
        }
        with pytest.raises(VersionConflictError):
            async with harness.database.engine.begin() as connection:
                await service.apply_definitions(
                    connection,
                    [parse_definition(changed)],
                    publication=PublicationOptions(
                        layout_sources=(layout(("name",)),),
                        expected_layout_revision=str(preview["layoutBaseRevision"]),
                    ),
                )
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            definition = await registry.get(connection, ENTITY)
            assert "newField" not in {field.key for field in definition.fields}

    run_identity_scenario(scenario)


def test_layout_source_loading_plan_and_guarded_apply(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        source = tmp_path / "source"
        target = source / "layouts" / ENTITY
        target.mkdir(parents=True)
        (source / f"{ENTITY}.json").write_text(json.dumps(document()), encoding="utf-8")
        (target / "list.json").write_text(json.dumps(layout()), encoding="utf-8")
        service = await harness.container.get(SchemaApplier)
        plan = await service.preview(source)
        assert plan["applied"] is False
        assert plan["layoutChanges"] == [{"entity": ENTITY, "kind": "list"}]
        result = await service.apply(
            source,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
            expected_layout_revision=str(plan["layoutBaseRevision"]),
            expected_layout_source_digest=str(plan["layoutSourceDigest"]),
        )
        assert result == [ENTITY]
        assert (await service.preview(source))["layoutChanges"] == []

    run_identity_scenario(scenario)


def test_kanban_status_and_position_advance_once_and_noop_is_stable() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        first = await create(harness, admin.id, "First")
        second = await create(harness, admin.id, "Second")
        commands = await harness.container.get(KanbanCommands)
        queries = await harness.container.get(KanbanQueries)
        initial = await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        moved = await commands.move(
            admin.id,
            ENTITY,
            KanbanMove(
                second.id,
                second.version,
                second.model_revision,
                integer_value(initial["boardRevision"]),
                "todo",
                Placement("before", first.id),
                replay_key("move-before-first"),
            ),
        )
        assert moved["version"] == second.version + 1
        assert moved["changed"] is True
        cards = await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        assert [item["id"] for item in object_items(cards["items"])] == [
            str(second.id),
            str(first.id),
        ]
        same = await commands.move(
            admin.id,
            ENTITY,
            KanbanMove(
                second.id,
                integer_value(moved["version"]),
                second.model_revision,
                integer_value(moved["boardRevision"]),
                "todo",
                Placement("before", first.id),
                replay_key("repeat-position"),
            ),
        )
        assert same["changed"] is False
        assert same["version"] == moved["version"]
        with pytest.raises(VersionConflictError):
            await commands.move(
                admin.id,
                ENTITY,
                KanbanMove(
                    second.id,
                    second.version,
                    second.model_revision,
                    integer_value(moved["boardRevision"]),
                    "done",
                    Placement("end"),
                    replay_key("stale-record"),
                ),
            )
        changed = await commands.move(
            admin.id,
            ENTITY,
            KanbanMove(
                second.id,
                integer_value(moved["version"]),
                second.model_revision,
                integer_value(moved["boardRevision"]),
                "done",
                Placement("end"),
                replay_key("move-done"),
            ),
        )
        assert changed["version"] == integer_value(moved["version"]) + 1
        assert [
            item["id"]
            for item in object_items(
                (await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo")))[
                    "items"
                ]
            )
        ] == [str(first.id)]
        assert [
            item["id"]
            for item in object_items(
                (await queries.cards(admin.id, ENTITY, KanbanPageQuery("done")))[
                    "items"
                ]
            )
        ] == [str(second.id)]

    run_identity_scenario(scenario)


def test_kanban_reorder_and_data_roll_back_together() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        row = await create(harness, admin.id, "Rollback")
        command = await harness.container.get(KanbanCommands)
        query = await harness.container.get(KanbanQueries)
        board = await query.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        uow = await harness.container.get(IUnitOfWork)

        async def failed() -> None:
            await command.move(
                admin.id,
                ENTITY,
                KanbanMove(
                    row.id,
                    row.version,
                    row.model_revision,
                    integer_value(board["boardRevision"]),
                    "done",
                    Placement(),
                    replay_key("rollback-move"),
                ),
            )
            raise DeliberateRollbackError

        with pytest.raises(DeliberateRollbackError):
            await uow.execute(failed)
        reader = await harness.container.get(RecordReader)
        current = await reader.get(ENTITY, row.id)
        assert current.values["status"] == "todo"
        assert current.version == row.version
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(positions))
                == 0
            )

    run_identity_scenario(scenario)


def test_concurrent_kanban_moves_cannot_lose_a_status_update() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        row = await create(harness, admin.id, "Race")
        command = await harness.container.get(KanbanCommands)
        query = await harness.container.get(KanbanQueries)
        board = await query.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        board_revision = integer_value(board["boardRevision"])
        results = await asyncio.gather(
            command.move(
                admin.id,
                ENTITY,
                KanbanMove(
                    row.id,
                    row.version,
                    row.model_revision,
                    board_revision,
                    "done",
                    Placement(),
                    replay_key("concurrent-done"),
                ),
            ),
            command.move(
                admin.id,
                ENTITY,
                KanbanMove(
                    row.id,
                    row.version,
                    row.model_revision,
                    board_revision,
                    "in_progress",
                    Placement(),
                    replay_key("concurrent-progress"),
                ),
            ),
            return_exceptions=True,
        )
        assert sum(isinstance(result, dict) for result in results) == 1
        assert sum(isinstance(result, VersionConflictError) for result in results) == 1
        reader = await harness.container.get(RecordReader)
        assert (await reader.get(ENTITY, row.id)).version == row.version + 1

    run_identity_scenario(scenario)


def test_calendar_date_half_open_query_and_round_trip_reschedule() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, document(date_calendar=True))
        row = await create(
            harness, admin.id, "Day", startDate="2026-09-15", endDate="2026-09-15"
        )
        queries = await harness.container.get(CalendarQueries)
        first = await queries.events(
            admin.id,
            ENTITY,
            CalendarQuery("2026-09-15T00:00:00Z", "2026-09-16T00:00:00Z"),
        )
        assert len(array_value(first["events"])) == 1
        assert nested_value(first, "events", 0, "endExclusive") == "2026-09-16"
        assert (
            await queries.events(
                admin.id,
                ENTITY,
                CalendarQuery("2026-09-16T00:00:00Z", "2026-09-17T00:00:00Z"),
            )
        )["events"] == []
        commands = await harness.container.get(CalendarCommands)
        updated = await commands.reschedule(
            admin.id,
            ENTITY,
            CalendarChange(
                row.id,
                row.version,
                row.model_revision,
                "2026-09-17",
                "2026-09-20",
                all_day=True,
            ),
        )
        assert date_value(updated.values["endDate"]).isoformat() == "2026-09-19"
        assert updated.version == row.version + 1

    run_identity_scenario(scenario)


def test_calendar_duration_and_explicit_end_produce_consistent_sql_ranges() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        first = await create(
            harness, admin.id, "Duration", start="2026-09-15T09:00:00Z", duration=7200
        )
        explicit_end = await create(
            harness,
            admin.id,
            "Explicit end",
            start="2026-09-15T09:00:00Z",
            end="2026-09-15T09:30:00Z",
        )
        assert explicit_end.values["duration"] == 30 * 60
        queries = await harness.container.get(CalendarQueries)
        result = await queries.events(
            admin.id,
            ENTITY,
            CalendarQuery("2026-09-15T10:00:00Z", "2026-09-15T12:00:00Z"),
        )
        assert [item["recordId"] for item in object_items(result["events"])] == [
            str(first.id)
        ]
        assert (
            nested_value(result, "events", 0, "endExclusive") == "2026-09-15T11:00:00Z"
        )

    run_identity_scenario(scenario)


def test_preferences_use_own_version_and_noop_not_user_record_version() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(UserPreferences)
        original = await service.get(admin.id)
        assert original.version == 0
        updated = await service.replace(
            admin.id, 0, {"theme": "dark", "timeZone": "Europe/Helsinki"}
        )
        assert updated.version == 1
        assert updated.values["theme"] == "dark"
        assert (await service.replace(admin.id, 1, updated.values)).version == 1
        with pytest.raises(VersionConflictError):
            await service.replace(admin.id, 0, {"theme": "light"})
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(preferences.c.version).where(
                        preferences.c.user_id == admin.id
                    )
                )
                == 1
            )
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("User", admin.id)).version == admin.version

    run_identity_scenario(scenario)


def test_pane_preferences_reload_and_recovery_leave_records_and_storage_untouched() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        record = await create(harness, admin.id, "Preserved record")
        reader = await harness.container.get(RecordReader)
        before = await reader.get(ENTITY, record.id)
        user_before = await reader.get("User", admin.id)
        service = await harness.container.get(UserPreferences)
        settings: dict[str, object] = {
            "records": {
                ENTITY: {"paneWidth": 420, "columns": ["name"], "widths": {"name": 160}}
            }
        }
        saved = await service.replace(admin.id, 0, settings)
        other = create_container(harness.settings)
        try:
            assert await (await other.get(UserPreferences)).get(admin.id) == saved
        finally:
            await other.close()
        assert await reader.get(ENTITY, record.id) == before
        assert await reader.get("User", admin.id) == user_before
        damaged = saved.values | {
            "records": {ENTITY: {"paneWidth": "broken", "columns": ["name"]}}
        }
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(preferences)
                .where(preferences.c.user_id == admin.id)
                .values(values_json=json.dumps(damaged))
            )
            original = (
                (
                    await connection.execute(
                        select(preferences).where(preferences.c.user_id == admin.id)
                    )
                )
                .mappings()
                .one()
            )
            count = await connection.scalar(select(func.count()).select_from(audit))
        recovered = await service.get(admin.id)
        assert recovered.version == saved.version
        assert recovered.recovered == (f"records.{ENTITY}.paneWidth",)
        assert nested_value(recovered.values, "records", ENTITY) == {
            "columns": ["name"]
        }
        async with harness.database.engine.connect() as connection:
            actual = (
                (
                    await connection.execute(
                        select(preferences).where(preferences.c.user_id == admin.id)
                    )
                )
                .mappings()
                .one()
            )
            assert actual == original
            assert (
                await connection.scalar(select(func.count()).select_from(audit))
                == count
            )
        assert await reader.get(ENTITY, record.id) == before
        assert await reader.get("User", admin.id) == user_before

    run_identity_scenario(scenario)


def test_preferences_are_isolated_per_user_and_outer_rollback() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        administration = await harness.container.get(UserAdministration)
        member = await administration.create(
            admin.id,
            email="prefs@example.com",
            display_name="Prefs",
            password=password_value(),
        )
        service = await harness.container.get(UserPreferences)
        await service.replace(admin.id, 0, {"theme": "dark"})
        assert (await service.get(member.id)).values["theme"] == "system"
        uow = await harness.container.get(IUnitOfWork)

        async def failed() -> None:
            await service.replace(member.id, 0, {"theme": "light"})
            raise DeliberateRollbackError

        with pytest.raises(DeliberateRollbackError):
            await uow.execute(failed)
        assert (await service.get(member.id)).version == 0
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(preferences)
                    .where(preferences.c.user_id == member.id)
                )
                == 0
            )

    run_identity_scenario(scenario)


def test_unknown_timezone_rejected_without_storing_preferences() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(UserPreferences)
        with pytest.raises(RecordError):
            await service.replace(admin.id, 0, {"timeZone": "Not/A_Real_Zone"})
        assert (await service.get(admin.id)).version == 0

    run_identity_scenario(scenario)


def test_layout_and_preferences_survive_new_application_container() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(("name", "status")),))
        service = await harness.container.get(UserPreferences)
        saved = await service.replace(admin.id, 0, {"density": "compact"})
        original_layout = await (await harness.container.get(LayoutQueries)).get(
            admin.id, ENTITY, "list"
        )
        other = create_container(harness.settings)
        try:
            actual = await (await other.get(UserPreferences)).get(admin.id)
            assert actual == saved
            current_layout = await (await other.get(LayoutQueries)).get(
                admin.id, ENTITY, "list"
            )
            assert current_layout == original_layout
        finally:
            await other.close()

    run_identity_scenario(scenario)


def test_mobile_layout_publication_preserves_existing_layout() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        async with harness.database.engine.begin() as connection:
            original = await connection.scalar(select(layout_table.c.source_json))
            assert not await PresentationSchema.install(connection)
            assert not await PresentationSchema.install(connection)
            assert (
                await connection.scalar(select(layout_table.c.source_json)) == original
            )
        await apply(
            harness,
            layouts=(
                layout(),
                {
                    "formatVersion": 3,
                    "entity": ENTITY,
                    "kind": "mobile_create",
                    "fields": ["name", "status"],
                },
            ),
        )
        queries = await harness.container.get(LayoutQueries)
        result = await queries.get(admin.id, ENTITY, "mobile_create")
        assert result["formatVersion"] == CARD_LAYOUT_FORMAT_VERSION
        placed = [
            str(child["field"])
            for child in cast(
                "list[dict[str, object]]", nested_value(result, "main", "children")
            )
        ]
        for tab in cast("list[dict[str, object]]", result["tabs"]):
            placed.extend(
                str(widget["field"])
                for widget in cast("list[dict[str, object]]", tab["widgets"])
                if widget["kind"] == "field"
            )
        assert {"name", "status"} <= set(placed)
        async with harness.database.engine.connect() as connection:
            source = await connection.scalar(
                select(layout_table.c.source_json).where(
                    layout_table.c.kind == "mobile_create"
                )
            )
            assert json.loads(str(source))["fields"] == ["name", "status"]

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("operation", "expected"),
    [
        ("sum", "30.00"),
        ("avg", "15.00"),
        ("min", "10.00"),
        ("max", "20.00"),
        ("count", "2"),
    ],
)
def test_kanban_aggregates_and_color_rules_use_full_authorized_selection(
    operation: str,
    expected: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = document()
        ui = cast("dict[str, object]", source["ui"])
        views = cast("dict[str, object]", ui["recordViews"])
        kanban = cast("dict[str, object]", views["kanban"])
        kanban["aggregate"] = {"operation": operation, "field": "amount"}
        kanban["coloring"] = {
            "mode": "conditions",
            "rules": [
                {
                    "color": "#123456",
                    "filters": [{"field": "amount", "op": "gte", "value": "15.00"}],
                },
                {
                    "color": "#654321",
                    "filters": [{"field": "status", "op": "eq", "value": "todo"}],
                },
            ],
        }
        await apply(harness, source)
        first = await create(harness, admin.id, "First", amount="10.00")
        second = await create(harness, admin.id, "Second", amount="20.00")
        await create(harness, admin.id, "Other column", amount="99.00", status="done")
        queries = await harness.container.get(KanbanQueries)
        columns = object_items((await queries.columns(admin.id, ENTITY))["columns"])
        todo = next(column for column in columns if column["optionKey"] == "todo")
        assert Decimal(str(nested_value(todo, "aggregate", "value"))) == Decimal(
            expected
        )
        cards = object_items(
            (await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo")))["items"]
        )
        colors = {str(card["id"]): card["presentationColor"] for card in cards}
        assert colors[str(first.id)] == "#654321"
        assert colors[str(second.id)] == "#123456"

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("operation", "field", "expected"),
    [
        ("count", "name", 2),
        ("min", "name", "First"),
        ("max", "name", "Second"),
        ("min", "startDate", "2026-09-01"),
        ("max", "startDate", "2026-09-03"),
    ],
)
def test_kanban_aggregates_compatible_non_numeric_record_values(
    operation: str,
    field: str,
    expected: str | int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = document()
        kanban = cast(
            "dict[str, object]", nested_value(source, "ui", "recordViews", "kanban")
        )
        kanban["aggregate"] = {"operation": operation, "field": field}
        await apply(harness, source)
        await create(harness, admin.id, "First", startDate="2026-09-01")
        await create(harness, admin.id, "Second", startDate="2026-09-03")
        await create(
            harness, admin.id, "Other column", status="done", startDate="2026-09-10"
        )
        queries = await harness.container.get(KanbanQueries)
        columns = object_items((await queries.columns(admin.id, ENTITY))["columns"])
        todo = next(column for column in columns if column["optionKey"] == "todo")
        assert nested_value(todo, "aggregate", "value") == expected

    run_identity_scenario(scenario)


def test_calendar_color_rules_override_legacy_and_fall_back() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = document()
        calendar = cast(
            "dict[str, object]", nested_value(source, "ui", "recordViews", "calendar")
        )
        calendar["coloring"] = {
            "mode": "conditions",
            "rules": [
                {
                    "color": "#123456",
                    "filters": [{"field": "amount", "op": "gte", "value": "15"}],
                }
            ],
        }
        await apply(harness, source)
        first = await create(
            harness,
            admin.id,
            "Match",
            amount="20",
            start="2026-09-28T12:00:00Z",
            end="2026-09-28T14:00:00Z",
        )
        second = await create(
            harness,
            admin.id,
            "Fallback",
            amount="10",
            start="2026-09-28T15:00:00Z",
            end="2026-09-28T16:00:00Z",
        )
        queries = await harness.container.get(CalendarQueries)
        result = await queries.events(
            admin.id,
            ENTITY,
            CalendarQuery("2026-09-28T00:00:00Z", "2026-09-29T00:00:00Z"),
        )
        events = {
            str(event["recordId"]): event for event in object_items(result["events"])
        }
        assert events[str(first.id)]["color"] == "#123456"
        assert "color" not in events[str(second.id)]

    run_identity_scenario(scenario)
