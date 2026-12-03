"""PostgreSQL acceptance coverage for metadata-driven dynamic record filtering."""

import asyncio
import json
import os
from collections.abc import Awaitable, Callable, Iterator
from pathlib import Path
from typing import cast
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.data_cli import build_parser, run
from mp_crm.core.config import Settings, load_settings
from mp_crm.orm import Database, SqlAlchemyUnitOfWork
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.records import RecordReader, RecordWriter, SchemaApplier
from mp_crm.records.errors import RecordError
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository

TEST_DATABASE_ENV = "MP_CRM_TEST_DATABASE_URL"


def _database_url() -> str:
    """Read integration DB URL from test environment."""
    value = os.environ.get(TEST_DATABASE_ENV)
    if value is None:
        pytest.skip(f"{TEST_DATABASE_ENV} is required for PostgreSQL integration tests")
    return value


@pytest.fixture(autouse=True)
def isolated_registry(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Give both the record API and CLI a fresh registry for each scenario."""
    owner = make_url(_database_url())
    namespace = f"dynamic_records_{uuid4().hex}"
    engine = create_engine(owner)
    try:
        with engine.begin() as connection:
            connection.execute(CreateSchema(namespace))
        try:
            scoped = owner.update_query_dict({"options": f"-csearch_path={namespace}"})
            monkeypatch.setenv(
                TEST_DATABASE_ENV, scoped.render_as_string(hide_password=False)
            )
            yield
        finally:
            with engine.begin() as connection:
                connection.execute(DropSchema(namespace, cascade=True))
    finally:
        engine.dispose()


def _run_records_scenario[T](
    tmp_path: Path,
    definitions: list[dict[str, object]],
    scenario: Callable[[RecordWriter, RecordReader], Awaitable[T]],
) -> T:
    """Create a temporary metadata set and execute an async records scenario."""

    async def run_scenario() -> T:
        settings = Settings.model_validate(
            {"env": "test", "database_url": _database_url()}
        )
        database = Database(settings)
        metadata_dir = tmp_path / "metadata"
        _write_metadata(metadata_dir, definitions)
        try:
            registry = Registry()
            applier = SchemaApplier(database.engine, registry)
            await applier.apply(metadata_dir)
            uow = SqlAlchemyUnitOfWork(database.session_factory)
            repository = RecordRepository(uow, registry)
            writer = RecordWriter(
                uow, registry, repository, resources=ResourceStore(repository, registry)
            )
            reader = RecordReader(uow, registry, repository)
            return await scenario(writer, reader)
        finally:
            await database.close()

    return asyncio.run(run_scenario())


async def _run_cli_list(
    tmp_path: Path,
    *,
    object_key: str,
    filters: list[dict[str, object]] | None = None,
    filters_file_payload: str | None = None,
    filters_file: Path | None = None,
) -> list[dict[str, object]]:
    """Run the CLI list command and return decoded results."""
    parser = build_parser()
    env_file = tmp_path / "mp-crm.env"
    env_file.write_text(
        f"MP_CRM_DATABASE_URL={_database_url()}\n",
        encoding="utf-8",
    )
    arguments = [
        "--env-file",
        str(env_file),
        "records",
        "list",
        object_key,
        "--limit",
        "20",
        "--offset",
        "0",
    ]

    if filters_file_payload is not None:
        filters_path = tmp_path / "filters.json"
        filters_path.write_text(filters_file_payload, encoding="utf-8")
        arguments.extend(["--filters-file", str(filters_path)])
    elif filters_file is not None:
        arguments.extend(["--filters-file", str(filters_file)])
    elif filters is not None:
        filters_path = tmp_path / "filters.json"
        filters_path.write_text(json.dumps(filters), encoding="utf-8")
        arguments.extend(["--filters-file", str(filters_path)])

    parsed = parser.parse_args(arguments)

    async def run_command() -> object:
        settings = load_settings(parsed.env_file)
        container = create_container(settings)
        try:
            return await run(parsed, container)
        finally:
            await container.close()

    result = await run_command()
    if not isinstance(result, list):
        error_message = "CLI list command must return an array"
        raise TypeError(error_message)
    return cast("list[dict[str, object]]", result)


def _write_metadata(directory: Path, definitions: list[dict[str, object]]) -> None:
    directory.mkdir()
    for definition in definitions:
        key = definition["key"]
        path = directory / f"{key}.json"
        path.write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")


def _contact_definition() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "ExampleContact",
        "titleField": "name",
        "persistence": "physical",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "priority": {"type": "integer", "defaultValue": 0},
            "active": {"type": "boolean", "defaultValue": False},
            "score": {"type": "decimal", "defaultValue": "0"},
            "note": {"type": "short_text"},
            "happenedAt": {"type": "date"},
            "stampedAt": {"type": "datetime"},
        },
    }


def _project_definition() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "ExampleProject",
        "titleField": "name",
        "persistence": "physical",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "active": {"type": "boolean", "defaultValue": False},
        },
    }


@pytest.mark.integration
def test_duration_filter_and_sort_preserve_whole_seconds(tmp_path: Path) -> None:
    definition = _contact_definition()
    fields = cast("dict[str, object]", definition["fields"])
    fields["elapsed"] = {"type": "duration"}

    async def scenario(writer: RecordWriter, reader: RecordReader) -> None:
        for name, elapsed in (("Long", 5400), ("Zero", 0), ("Short", 60)):
            await writer.create("ExampleContact", {"name": name, "elapsed": elapsed})
        ordered = await reader.list(
            "ExampleContact", 10, 0, sort_field="elapsed", sort_direction="asc"
        )
        assert [item.values["elapsed"] for item in ordered] == [0, 60, 5400]
        filtered = await reader.list(
            "ExampleContact",
            10,
            0,
            filters=[{"field": "elapsed", "op": "gte", "value": 60}],
            sort_field="elapsed",
            sort_direction="desc",
        )
        assert [item.values["elapsed"] for item in filtered] == [5400, 60]
        with pytest.raises(RecordError):
            await writer.create("ExampleContact", {"name": "Invalid", "elapsed": -1})
        assert {
            cast("str", item.values["name"])
            for item in await reader.list("ExampleContact", 10, 0)
        } == {
            "Long",
            "Zero",
            "Short",
        }

    _run_records_scenario(tmp_path, [definition], scenario)


@pytest.mark.integration
def test_filter_absent_or_empty_keeps_default_behavior(tmp_path: Path) -> None:
    """A. None and [] do not change list results."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            for payload in [
                cast(
                    "dict[str, object]",
                    {"name": "Zero", "priority": 0, "active": True},
                ),
                cast(
                    "dict[str, object]",
                    {"name": "One", "priority": 1, "active": False},
                ),
                cast(
                    "dict[str, object]",
                    {"name": "Two", "priority": 2, "active": True},
                ),
            ]:
                await writer.create("ExampleContact", payload)

            default = await reader.list("ExampleContact", 10, 0)
            absent = await reader.list("ExampleContact", 10, 0, filters=None)
            empty = await reader.list("ExampleContact", 10, 0, filters=[])

            expected = [item.id for item in default]
            assert [item.id for item in absent] == expected
            assert [item.id for item in empty] == expected

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_eq_filter_distinguishes_scalar_values(tmp_path: Path) -> None:
    """B. eq preserves zero/false; cleared text uses the null predicate."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create(
                "ExampleContact",
                {"name": "PriorityZero", "priority": 0, "active": False, "note": ""},
            )
            await writer.create(
                "ExampleContact",
                {"name": "ActiveFalse", "priority": 1, "active": False, "note": "zero"},
            )
            await writer.create(
                "ExampleContact",
                {"name": "EmptyNote", "priority": 1, "active": True, "note": ""},
            )

            priority_zero = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "priority", "op": "eq", "value": 0}],
            )
            false_flag = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "active", "op": "eq", "value": False}],
            )
            empty_note = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "note", "op": "is_null"}],
            )

            assert [item.values["name"] for item in priority_zero] == ["PriorityZero"]
            assert {cast("str", item.values["name"]) for item in false_flag} == {
                "PriorityZero",
                "ActiveFalse",
            }
            assert [item.values["name"] for item in empty_note] == [
                "PriorityZero",
                "EmptyNote",
            ]
            assert all(item.values["note"] is None for item in empty_note)
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "note", "op": "eq", "value": ""}],
                )

            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "priority", "op": "eq", "value": "0"}],
                )
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "active", "op": "eq", "value": "true"}],
                )

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_ordered_filters_and_generic_text_search(tmp_path: Path) -> None:
    """Legacy comparison operators and bounded multi-field search remain available."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            payloads: tuple[dict[str, object], ...] = (
                {"name": "One", "priority": 1, "note": "ordinary"},
                {"name": "Two", "priority": 2, "note": "Needle in notes"},
                {"name": "Needle title", "priority": 3, "note": "other"},
            )
            for payload in payloads:
                await writer.create("ExampleContact", payload)

            expectations = {
                "ne": {"One", "Needle title"},
                "lt": {"One"},
                "lte": {"One", "Two"},
                "gt": {"Needle title"},
                "gte": {"Two", "Needle title"},
            }
            for operator, names in expectations.items():
                rows = await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "priority", "op": operator, "value": 2}],
                )
                assert {cast("str", row.values["name"]) for row in rows} == names

            found = await reader.list("ExampleContact", 10, 0, search="needle")
            assert {cast("str", row.values["name"]) for row in found} == {
                "Two",
                "Needle title",
            }

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_in_filter_and_empty_or_invalid_values(tmp_path: Path) -> None:
    """C. in supports list matching, empty list and rejects invalid values."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            for payload in [
                cast("dict[str, object]", {"name": "Zero", "priority": 0}),
                cast("dict[str, object]", {"name": "One", "priority": 1}),
                cast("dict[str, object]", {"name": "Two", "priority": 2}),
                cast("dict[str, object]", {"name": "TwoAgain", "priority": 2}),
            ]:
                await writer.create("ExampleContact", payload)

            selected = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "priority", "op": "in", "value": [0, 2]}],
            )
            assert {cast("str", item.values["name"]) for item in selected} == {
                "Zero",
                "Two",
                "TwoAgain",
            }
            assert (
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "priority", "op": "in", "value": []}],
                )
                == []
            )

            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "priority", "op": "in", "value": [0, "2"]}],
                )
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "priority", "op": "in", "value": [0, None]}],
                )

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_is_null_filter_targets_db_null(tmp_path: Path) -> None:
    """D. Cleared scalar text is stored as NULL; nonempty text remains distinct."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create("ExampleContact", {"name": "Null", "priority": 1})
            await writer.create(
                "ExampleContact",
                {"name": "Empty", "priority": 1, "note": ""},
            )
            await writer.create(
                "ExampleContact",
                {"name": "FalseNote", "priority": 1, "note": "x", "active": False},
            )

            null_notes = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "note", "op": "is_null"}],
            )
            assert [item.values["name"] for item in null_notes] == ["Null", "Empty"]

            filled_notes = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "note", "op": "is_not_null"}],
            )
            assert [item.values["name"] for item in filled_notes] == [
                "FalseNote",
            ]

            without_x = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "note", "op": "not_contains", "value": "x"}],
            )
            assert without_x == []

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_multiple_filters_and_pagination_after_filtering(tmp_path: Path) -> None:
    """E. Multiple conditions are ANDed; pagination runs after where."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create(
                "ExampleContact", {"name": "Match1", "priority": 1, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "Drop1", "priority": 1, "active": False}
            )
            await writer.create(
                "ExampleContact", {"name": "Match2", "priority": 1, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "Drop2", "priority": 2, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "Match3", "priority": 1, "active": True}
            )

            conditions = [
                {"field": "priority", "op": "eq", "value": 1},
                {"field": "active", "op": "eq", "value": True},
            ]
            matched = await reader.list("ExampleContact", 10, 0, filters=conditions)
            matched_by_or = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[
                    {
                        "logic": "or",
                        "filters": [
                            {"field": "name", "op": "eq", "value": "Match1"},
                            {"field": "name", "op": "eq", "value": "Match3"},
                        ],
                    }
                ],
            )
            assert [item.values["name"] for item in matched_by_or] == [
                "Match1",
                "Match3",
            ]
            page_one = await reader.list("ExampleContact", 1, 0, filters=conditions)
            page_two = await reader.list("ExampleContact", 1, 1, filters=conditions)

            assert [item.values["name"] for item in matched] == [
                "Match1",
                "Match2",
                "Match3",
            ]
            assert [item.id for item in page_one + page_two] == [
                item.id for item in matched[:2]
            ]

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_archived_records_and_other_objects_are_excluded(tmp_path: Path) -> None:
    """F. list excludes soft-deleted and filters by object."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            active = await writer.create(
                "ExampleContact",
                {"name": "Active", "priority": 1, "active": True},
            )
            archived = await writer.create(
                "ExampleContact",
                {"name": "Archived", "priority": 1, "active": True},
            )
            await writer.create("ExampleProject", {"name": "Project", "active": True})
            await writer.archive("ExampleContact", archived.id, archived.version)

            filtered = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "active", "op": "eq", "value": True}],
            )

            assert [item.id for item in filtered] == [active.id]

        return inner()

    _run_records_scenario(
        tmp_path,
        [_contact_definition(), _project_definition()],
        scenario,
    )


@pytest.mark.integration
def test_count_active_records_and_archive_restore(tmp_path: Path) -> None:
    """K. Count ignores pagination, respects archive state, and filters by object."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            expected_contacts = 3
            expected_projects = 1
            assert await reader.count("ExampleContact") == 0

            contact_payloads: list[dict[str, object]] = [
                {"name": "Contact 1", "priority": 1, "active": True},
                {"name": "Contact 2", "priority": 2, "active": True},
                {"name": "Contact 3", "priority": 3, "active": False},
            ]
            contacts = [
                await writer.create("ExampleContact", payload)
                for payload in contact_payloads
            ]
            await writer.create("ExampleProject", {"name": "Project", "active": False})

            count = await reader.count("ExampleContact")
            assert count == expected_contacts
            assert isinstance(count, int)
            assert (
                await reader.count("ExampleContact", filters=None) == expected_contacts
            )
            assert await reader.count("ExampleContact", filters=[]) == expected_contacts

            listed = await reader.list("ExampleContact", 1, 0)
            assert len(listed) == 1
            assert await reader.count("ExampleContact") == expected_contacts

            archived = await writer.archive(
                "ExampleContact", contacts[1].id, contacts[1].version
            )
            archived_count = expected_contacts - 1
            assert await reader.count("ExampleContact") == archived_count
            restored = await writer.restore(
                "ExampleContact", archived.id, archived.version
            )
            assert await reader.count("ExampleContact") == expected_contacts

            project_count = await reader.count("ExampleProject")
            assert project_count == expected_projects
            assert isinstance(restored.id, object)

        return inner()

    _run_records_scenario(
        tmp_path,
        [_contact_definition(), _project_definition()],
        scenario,
    )


@pytest.mark.integration
def test_count_reuses_typed_filters(tmp_path: Path) -> None:
    """L. count returns typed-query-compatible counts across filters."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            payloads: list[dict[str, object]] = [
                {
                    "name": "A",
                    "priority": 0,
                    "active": False,
                    "note": None,
                    "score": "1.25",
                },
                {
                    "name": "B",
                    "priority": 1,
                    "active": True,
                    "note": "",
                    "score": "2.50",
                },
                {
                    "name": "C",
                    "priority": 1,
                    "active": False,
                    "note": None,
                    "score": "1.25",
                },
                {
                    "name": "D",
                    "priority": 2,
                    "active": True,
                    "note": "x",
                    "score": "3.00",
                },
            ]
            for payload in payloads:
                await writer.create("ExampleContact", payload)

            expected_active_false_count = 2
            expected_priority_count = 3
            expected_note_null_count = 3
            expected_combined_count = 2
            expected_empty_filter_count = 0
            expected_score_count = 2
            expected_absent_count = 0

            active_false_filter: list[dict[str, object]] = [
                {"field": "active", "op": "eq", "value": False}
            ]
            priority_filter: list[dict[str, object]] = [
                {"field": "priority", "op": "in", "value": [0, 1]}
            ]
            note_null_filter: list[dict[str, object]] = [
                {"field": "note", "op": "is_null"}
            ]
            combined_filter: list[dict[str, object]] = [
                {"field": "priority", "op": "in", "value": [0, 1]},
                {"field": "active", "op": "eq", "value": False},
            ]
            empty_filter: list[dict[str, object]] = [
                {"field": "priority", "op": "in", "value": []}
            ]
            score_filter: list[dict[str, object]] = [
                {"field": "score", "op": "eq", "value": "1.25"}
            ]
            absent_filter: list[dict[str, object]] = [
                {"field": "name", "op": "eq", "value": "Absent"}
            ]

            assert (
                await reader.count("ExampleContact", filters=active_false_filter)
                == expected_active_false_count
            )
            assert (
                await reader.count("ExampleContact", filters=priority_filter)
                == expected_priority_count
            )
            assert (
                await reader.count("ExampleContact", filters=note_null_filter)
                == expected_note_null_count
            )
            assert (
                await reader.count("ExampleContact", filters=combined_filter)
                == expected_combined_count
            )
            assert (
                await reader.count("ExampleContact", filters=empty_filter)
                == expected_empty_filter_count
            )
            assert (
                await reader.count("ExampleContact", filters=score_filter)
                == expected_score_count
            )
            assert (
                await reader.count("ExampleContact", filters=absent_filter)
                == expected_absent_count
            )

            active_false_listed = await reader.list(
                "ExampleContact", 100, 0, filters=active_false_filter
            )
            priority_listed = await reader.list(
                "ExampleContact", 100, 0, filters=priority_filter
            )
            note_null_listed = await reader.list(
                "ExampleContact", 100, 0, filters=note_null_filter
            )
            combined_listed = await reader.list(
                "ExampleContact", 100, 0, filters=combined_filter
            )
            empty_listed = await reader.list(
                "ExampleContact", 100, 0, filters=empty_filter
            )
            score_listed = await reader.list(
                "ExampleContact", 100, 0, filters=score_filter
            )
            absent_listed = await reader.list(
                "ExampleContact", 100, 0, filters=absent_filter
            )

            assert len(active_false_listed) == expected_active_false_count
            assert len(priority_listed) == expected_priority_count
            assert len(note_null_listed) == expected_note_null_count
            assert len(combined_listed) == expected_combined_count
            assert len(empty_listed) == expected_empty_filter_count
            assert len(score_listed) == expected_score_count
            assert len(absent_listed) == expected_absent_count

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_count_rejects_invalid_filters(tmp_path: Path) -> None:
    """M. count shares invalid filter and object errors with list."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create("ExampleContact", {"name": "A", "priority": 0})

            unknown_field_filters: list[dict[str, object]] = [
                {"field": "unknown", "op": "eq", "value": 0}
            ]
            unknown_operator_filters: list[dict[str, object]] = [
                {"field": "priority", "op": "neq", "value": 0}
            ]
            wrong_type_filters: list[dict[str, object]] = [
                {"field": "priority", "op": "eq", "value": "1"}
            ]

            with pytest.raises(RecordError):
                await reader.count(
                    "ExampleContact",
                    filters=unknown_field_filters,
                )
            with pytest.raises(RecordError):
                await reader.count(
                    "ExampleContact",
                    filters=unknown_operator_filters,
                )
            with pytest.raises(RecordError):
                await reader.count(
                    "ExampleContact",
                    filters=wrong_type_filters,
                )

            with pytest.raises(RecordError):
                await reader.count("MissingObject")

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_record_sort_default_asc_desc_nulls_and_ties(tmp_path: Path) -> None:
    """N. Sorting defaults to created_at ordering and supports explicit field sort."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            payloads: list[dict[str, object]] = [
                {"name": "A", "priority": 20},
                {"name": "B", "priority": 3},
                {"name": "C", "priority": 11},
                {"name": "D", "priority": None},
                {"name": "E", "priority": 3},
            ]
            created = [
                await writer.create("ExampleContact", payload) for payload in payloads
            ]

            default = await reader.list("ExampleContact", 10, 0)
            default_none = await reader.list("ExampleContact", 10, 0, sort_field=None)
            assert [item.id for item in default] == [item.id for item in default_none]
            assert [item.id for item in default] == [item.id for item in created]

            asc = await reader.list(
                "ExampleContact", 10, 0, sort_field="priority", sort_direction="asc"
            )
            desc = await reader.list(
                "ExampleContact", 10, 0, sort_field="priority", sort_direction="desc"
            )
            assert [item.values["priority"] for item in asc] == [3, 3, 11, 20, None]
            assert [item.values["priority"] for item in desc] == [20, 11, 3, 3, None]

            duplicate_priority_value = 3
            asc_three = [
                item.id
                for item in asc
                if item.values["priority"] == duplicate_priority_value
            ]
            desc_three = [
                item.id
                for item in desc
                if item.values["priority"] == duplicate_priority_value
            ]
            assert asc_three == sorted(asc_three)
            assert desc_three == sorted(desc_three)

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_record_sort_with_filters_and_pagination(tmp_path: Path) -> None:
    """O. Sorting happens before pagination and after active/object/archive filters."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            archived = await writer.create(
                "ExampleContact",
                {"name": "ArchiveMe", "priority": 10, "active": True},
            )
            await writer.create(
                "ExampleContact", {"name": "Top", "priority": 8, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "MiddleHigh", "priority": 6, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "MiddleLow", "priority": 4, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "Low", "priority": 2, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "Nope", "priority": 9, "active": False}
            )
            await writer.create("ExampleProject", {"name": "Project", "active": True})

            archived = await writer.archive(
                "ExampleContact", archived.id, archived.version
            )
            active_filter: list[dict[str, object]] = [
                {"field": "active", "op": "eq", "value": True}
            ]

            full = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=active_filter,
                sort_field="priority",
                sort_direction="desc",
            )
            first_page = await reader.list(
                "ExampleContact",
                2,
                0,
                filters=active_filter,
                sort_field="priority",
                sort_direction="desc",
            )
            second_page = await reader.list(
                "ExampleContact",
                2,
                2,
                filters=active_filter,
                sort_field="priority",
                sort_direction="desc",
            )

            assert [item.values["name"] for item in full] == [
                "Top",
                "MiddleHigh",
                "MiddleLow",
                "Low",
            ]
            assert [item.id for item in first_page + second_page] == [
                item.id for item in full
            ]
            expected_filtered_count = 4
            expected_page_size = 2
            assert len(full) == expected_filtered_count
            assert len(first_page) == expected_page_size
            assert len(second_page) == expected_page_size
            assert [item.values["name"] for item in first_page] == [
                "Top",
                "MiddleHigh",
            ]
            assert [item.values["name"] for item in second_page] == [
                "MiddleLow",
                "Low",
            ]

            assert (
                await reader.count("ExampleContact", filters=active_filter)
                == expected_filtered_count
            )

        return inner()

    _run_records_scenario(
        tmp_path, [_contact_definition(), _project_definition()], scenario
    )


@pytest.mark.integration
def test_record_sort_typed_values(tmp_path: Path) -> None:
    """P. Sorting uses native type order for decimal/date and datetime values."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            one_half = await writer.create(
                "ExampleContact",
                {
                    "name": "OneHalf",
                    "priority": 1,
                    "score": "1.5",
                    "happenedAt": "2026-09-13",
                    "stampedAt": "2026-01-01T09:00:00-05:00",
                },
            )
            ten = await writer.create(
                "ExampleContact",
                {
                    "name": "Ten",
                    "priority": 2,
                    "score": "10",
                    "happenedAt": "2026-09-11",
                    "stampedAt": "2026-01-01T11:00:00+03:00",
                },
            )
            two = await writer.create(
                "ExampleContact",
                {
                    "name": "Two",
                    "priority": 3,
                    "score": "2",
                    "happenedAt": "2026-09-12",
                    "stampedAt": "2026-01-01T07:00:00+00:00",
                },
            )

            score_asc = await reader.list(
                "ExampleContact", 10, 0, sort_field="score", sort_direction="asc"
            )
            score_desc = await reader.list(
                "ExampleContact", 10, 0, sort_field="score", sort_direction="desc"
            )
            assert [item.id for item in score_asc] == [
                one_half.id,
                two.id,
                ten.id,
            ]
            assert [item.id for item in score_desc] == [
                ten.id,
                two.id,
                one_half.id,
            ]

            date_asc = await reader.list(
                "ExampleContact",
                10,
                0,
                sort_field="happenedAt",
                sort_direction="asc",
            )
            assert [item.id for item in date_asc] == [ten.id, two.id, one_half.id]

            # UTC order differs from local time string order:
            # 07:00+00:00, 11:00+03:00, 09:00-05:00.
            time_asc = await reader.list(
                "ExampleContact",
                10,
                0,
                sort_field="stampedAt",
                sort_direction="asc",
            )
            assert [item.id for item in time_asc] == [two.id, ten.id, one_half.id]

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_record_sort_rejects_invalid_parameters(tmp_path: Path) -> None:
    """Q. Sorting rejects unknown, unsafe and unsupported parameters."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create("ExampleContact", {"name": "One", "priority": 1})

            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 10, 0, sort_field="unknown")
            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 10, 0, sort_field="")
            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 10, 0, sort_field="happenedAt.day")
            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 10, 0, sort_field="id")
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    sort_field="priority DESC; SELECT 1",
                )
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    sort_field="priority",
                    sort_direction="ASC",
                )
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    sort_field="priority",
                    sort_direction="sideways",
                )
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact", 10, 0, sort_field=None, sort_direction="desc"
                )

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
@pytest.mark.parametrize(
    "bad_filters",
    [
        [{"field": "missing", "op": "eq", "value": 0}],
        [{"field": "priority", "op": "neq", "value": 0}],
        [{"field": "priority", "op": "eq", "value": 0, "extra": 1}],
        [{"field": "priority", "op": "is_null", "value": None}],
        [{"field": "priority", "op": "eq"}],
        [{"field": "priority", "op": "in", "value": [0, "1"]}],
        {"field": "priority", "op": "eq", "value": 0},
        "not-an-array",
    ],
)
def test_invalid_filters_are_rejected(tmp_path: Path, bad_filters: object) -> None:
    """G. Invalid filter payloads are rejected before DB execution."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create("ExampleContact", {"name": "A", "priority": 1})
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=cast("list[object] | None", bad_filters),
                )

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_too_many_filters_and_invalid_pagination_rejected(tmp_path: Path) -> None:
    """G. Hard limits are validated in reader API."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create("ExampleContact", {"name": "A", "priority": 1})
            too_many = [{"field": "priority", "op": "eq", "value": 1}] * 21
            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 10, 0, filters=too_many)

            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 0, 0)
            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 101, 0)
            with pytest.raises(RecordError):
                await reader.list("ExampleContact", 10, -1)

            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[
                        {
                            "field": "priority",
                            "op": "in",
                            "value": list(range(101)),
                        }
                    ],
                )

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_typed_decimal_date_and_datetime_filters(tmp_path: Path) -> None:
    """H. decimal/date/datetime values are decoded by type and constraints."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create(
                "ExampleContact",
                {
                    "name": "RecordA",
                    "priority": 1,
                    "score": "1.25",
                    "happenedAt": "2026-09-12",
                    "stampedAt": "2026-09-12T10:00:00+02:00",
                },
            )
            await writer.create(
                "ExampleContact",
                {
                    "name": "RecordB",
                    "priority": 2,
                    "score": "2.5",
                    "happenedAt": "2026-09-13",
                    "stampedAt": "2026-09-12T10:01:00+02:00",
                },
            )

            decimal_filtered = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "score", "op": "eq", "value": "1.25"}],
            )
            date_filtered = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "happenedAt", "op": "eq", "value": "2026-09-12"}],
            )
            time_filtered = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[
                    {"field": "stampedAt", "op": "eq", "value": "2026-09-12T08:00:00Z"}
                ],
            )

            assert [item.values["name"] for item in decimal_filtered] == ["RecordA"]
            assert [item.values["name"] for item in date_filtered] == ["RecordA"]
            assert [item.values["name"] for item in time_filtered] == ["RecordA"]

            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "score", "op": "eq", "value": "NaN"}],
                )
            with pytest.raises(RecordError):
                await reader.list(
                    "ExampleContact",
                    10,
                    0,
                    filters=[{"field": "score", "op": "eq", "value": "Infinity"}],
                )

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_sql_literal_payload_not_interpolated(tmp_path: Path) -> None:
    """I. SQL-like payload values are compared as literals."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            payload = "' OR 1=1 --"
            await writer.create("ExampleContact", {"name": "Safe", "priority": 1})
            await writer.create("ExampleContact", {"name": payload, "priority": 1})

            matches = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=[{"field": "name", "op": "eq", "value": payload}],
            )
            assert [item.values["name"] for item in matches] == [payload]

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
def test_cli_list_filters_match_record_reader(tmp_path: Path) -> None:
    """J. CLI --filters-file returns same records as RecordReader with same payload."""

    def scenario(writer: RecordWriter, reader: RecordReader) -> Awaitable[None]:
        async def inner() -> None:
            await writer.create(
                "ExampleContact", {"name": "A", "priority": 0, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "B", "priority": 1, "active": True}
            )
            await writer.create(
                "ExampleContact", {"name": "C", "priority": 2, "active": True}
            )

            filters = [{"field": "priority", "op": "in", "value": [0, 2]}]
            reader_items = await reader.list(
                "ExampleContact",
                10,
                0,
                filters=cast("list[object] | None", filters),
            )
            cli_items = await _run_cli_list(
                tmp_path,
                object_key="ExampleContact",
                filters=cast("list[dict[str, object]]", filters),
            )

            assert [str(item.id) for item in reader_items] == [
                item["id"] for item in cli_items
            ]

        return inner()

    _run_records_scenario(tmp_path, [_contact_definition()], scenario)


@pytest.mark.integration
@pytest.mark.parametrize(
    ("filename", "payload"),
    [
        ("not-a-file.json", None),
        (None, '{"bad json"'),
    ],
)
def test_cli_filters_file_errors(
    tmp_path: Path, filename: str | None, payload: str | None
) -> None:
    """CLI surfaces actionable errors for invalid filters file inputs."""

    with pytest.raises(
        ValueError, match=r"Cannot read filters file|Invalid JSON in filters file"
    ):
        asyncio.run(
            _run_cli_list(
                tmp_path,
                object_key="ExampleContact",
                filters_file=(tmp_path / filename) if filename is not None else None,
                filters_file_payload=payload,
            )
        )


@pytest.mark.integration
def test_schema_apply_and_record_lifecycle(tmp_path: Path) -> None:
    """Legacy lifecycle smoke test for schema apply and CRUD operations."""
    source = tmp_path / "metadata"
    source.mkdir()
    _write_examples(source)

    async def scenario() -> None:
        database = Database(
            Settings.model_validate({"env": "test", "database_url": _database_url()})
        )
        try:
            registry = Registry()
            applier = SchemaApplier(database.engine, registry)
            await applier.apply(source)
            await applier.apply(source)
            uow = SqlAlchemyUnitOfWork(database.session_factory)
            repository = RecordRepository(uow, registry)
            writer = RecordWriter(
                uow, registry, repository, resources=ResourceStore(repository, registry)
            )
            reader = RecordReader(uow, registry, repository)

            contact = await writer.create(
                "ExampleContact",
                {"name": "Ada", "active": False, "credit": "0"},
            )
            assert contact.version == 1
            assert contact.values["active"] is False

            updated = await writer.update(
                "ExampleContact", contact.id, 1, {"name": "Ada Lovelace"}
            )
            archived = await writer.archive(
                "ExampleContact", contact.id, updated.version
            )
            assert archived.deleted_at is not None
            assert await reader.list("ExampleContact", 10, 0) == []

            restored = await writer.restore(
                "ExampleContact", contact.id, archived.version
            )
            assert (await reader.get("ExampleContact", restored.id)).values[
                "name"
            ] == "Ada Lovelace"
        finally:
            await database.close()

    asyncio.run(scenario())


def _write_examples(directory: Path) -> None:
    contact = {
        "formatVersion": 2,
        "key": "ExampleContact",
        "titleField": "name",
        "persistence": "physical",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "active": {"type": "boolean", "defaultValue": True},
            "credit": {"type": "decimal", "defaultValue": "0"},
        },
    }
    project = {
        "formatVersion": 2,
        "key": "ExampleProject",
        "titleField": "name",
        "persistence": "physical",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "completed": {"type": "boolean", "defaultValue": False},
        },
    }
    (directory / "ExampleContact.json").write_text(
        json.dumps(contact), encoding="utf-8"
    )
    (directory / "ExampleProject.json").write_text(
        json.dumps(project), encoding="utf-8"
    )
