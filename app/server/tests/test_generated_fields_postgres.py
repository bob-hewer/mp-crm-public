"""Persist generator state and initialize old rows in stable creation order."""

import asyncio
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.generated_values import generated_field_fingerprint
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_generated_fields import definition
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBJECT_KEY = "GeneratedValueCase"
INITIAL_VERSION = 7


async def _fill(writer: RecordWriter, actor_id: UUID, field: FieldDefinition) -> None:
    fingerprint = generated_field_fingerprint(field)
    batch = await writer.fill_generated_field_batch(
        OBJECT_KEY,
        field.id,
        actor_id=actor_id,
        expected_fingerprint=fingerprint,
        limit=1,
    )
    assert batch.processed == 1
    assert not batch.done
    assert batch.after is not None
    tail = await writer.fill_generated_field_batch(
        OBJECT_KEY,
        field.id,
        actor_id=actor_id,
        expected_fingerprint=fingerprint,
        limit=1,
        after=batch.after,
    )
    assert tail.processed == 1
    assert tail.done
    retry = await writer.fill_generated_field_batch(
        OBJECT_KEY,
        field.id,
        actor_id=actor_id,
        expected_fingerprint=fingerprint,
        limit=1,
    )
    assert retry.processed == 0
    assert retry.done


def test_oldest_rows_get_reserved_numbers_across_new_records_and_retries() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        applier_fields = {"name": {"type": "short_text"}}
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": OBJECT_KEY,
                    "titleField": "name",
                    "fields": applier_fields,
                }
            ],
        )
        # The first row deliberately sorts after the second by UUID. Creation
        # dates must lead the backfill order.
        first = await writer.create(
            OBJECT_KEY, {"name": "first"}, record_id=UUID(int=2)
        )
        second = await writer.create(
            OBJECT_KEY, {"name": "second"}, record_id=UUID(int=1)
        )
        source = definition(
            {
                "type": "auto_number",
                "config": {"prefix": "INV-", "suffix": "-A", "digits": 3, "start": 8},
            }
        )
        fields = cast("dict[str, object]", source["fields"])
        fields["token"] = {"type": "uuid", "config": {"version": INITIAL_VERSION}}
        await apply_test_definitions(harness, [source])
        one, two = await asyncio.gather(
            writer.create(OBJECT_KEY, {"name": "one"}),
            writer.create(OBJECT_KEY, {"name": "two"}),
        )
        assert {str(one.values["generated"]), str(two.values["generated"])} == {
            "INV-010-A",
            "INV-011-A",
        }
        assert UUID(str(one.values["token"])).version == INITIAL_VERSION
        assert one.values["token"] != two.values["token"]
        with pytest.raises(ValueValidationError):
            await writer.create(OBJECT_KEY, {"name": "invalid", "generated": "manual"})
        with pytest.raises(ValueValidationError):
            await writer.update(OBJECT_KEY, one.id, one.version, {"token": None})

        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            applied = await registry.get(connection, OBJECT_KEY)
        generated = applied.field("generated")
        token = applied.field("token")

        await _fill(writer, admin.id, generated)
        await _fill(writer, admin.id, token)
        filled_first = await reader.get(OBJECT_KEY, first.id)
        filled_second = await reader.get(OBJECT_KEY, second.id)
        assert filled_first.values["generated"] == "INV-008-A"
        assert filled_second.values["generated"] == "INV-009-A"
        assert filled_first.version == first.version + 2
        assert UUID(str(filled_second.values["token"])).version == INITIAL_VERSION
        assert (await reader.get(OBJECT_KEY, one.id)).values == one.values

        uow = await harness.container.get(IUnitOfWork)

        async def rollback_create() -> None:
            await writer.create(OBJECT_KEY, {"name": "rollback"})
            message = "abort generated record creation"
            raise ValueError(message)

        with pytest.raises(ValueError, match="abort generated record creation"):
            await uow.execute(rollback_create)
        after = await writer.create(OBJECT_KEY, {"name": "after"})
        assert after.values["generated"] == "INV-012-A"

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    "field_source",
    [
        {"type": "auto_number", "config": {"prefix": "INV-", "digits": 3}},
        {
            "type": "expression",
            "config": {
                "tags": [
                    {"id": "prefix", "kind": "text", "text": "INV-"},
                    {"id": "number", "kind": "number", "digits": 3},
                ],
            },
        },
    ],
)
def test_backup_restores_numbering_progress_across_installations(
    field_source: dict[str, object],
) -> None:
    archive = b""
    has_template = field_source["type"] == "expression"
    selection = [f"entity:{OBJECT_KEY}", f"records:{OBJECT_KEY}"]
    if has_template:
        selection.append("collaboration")
    selection.append("counters")
    model = definition(field_source)

    async def source(harness: IdentityHarness) -> None:
        nonlocal archive
        await harness.install_runtime()
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, [model])
        writer = await harness.container.get(RecordWriter)
        first = await writer.create(OBJECT_KEY, {"name": "first"})
        retired = await writer.create(OBJECT_KEY, {"name": "retired"})
        assert first.values["generated"] == "INV-001"
        await writer.delete(OBJECT_KEY, retired.id, retired.version)
        backup = await harness.container.get(BackupAdministration)
        uow = await harness.container.get(IUnitOfWork)
        archive = await uow.execute(
            lambda: backup.export(admin.id, selection), read=True
        )

    async def target(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        backup = await harness.container.get(BackupAdministration)
        uow = await harness.container.get(IUnitOfWork)
        partial = await uow.execute(
            lambda: backup.process(admin.id, archive, selection[:-1], {}, apply=False)
        )
        assert any(
            row["expected"] == "numberCounter"
            for row in cast("list[dict[str, object]]", partial["issues"])
        )
        if has_template:
            without_copies = await uow.execute(
                lambda: backup.process(
                    admin.id,
                    archive,
                    [key for key in selection if key != "collaboration"],
                    {},
                    apply=False,
                )
            )
            assert any(
                row["expected"] == "expressionState"
                for row in cast("list[dict[str, object]]", without_copies["issues"])
            )
        preview = await uow.execute(
            lambda: backup.process(admin.id, archive, selection, {}, apply=False)
        )
        assert preview["issues"] == []
        conflicts = cast("list[dict[str, str]]", preview["conflicts"])
        approved = {row["token"]: row["revision"] for row in conflicts}
        await uow.execute(
            lambda: backup.process(admin.id, archive, selection, approved, apply=True)
        )
        writer = await harness.container.get(RecordWriter)
        if has_template:
            reader = await harness.container.get(RecordReader)
            (restored,) = await reader.list(OBJECT_KEY, 10, 0)
            assert restored.values["generated"] == "INV-001"
            assert restored.expression_numbers == {"generated": "1"}
        created = await writer.create(OBJECT_KEY, {"name": "after restore"})
        assert created.values["generated"] == "INV-003"

    run_identity_scenario(source)
    run_identity_scenario(target)


def test_uuid_uniqueness_can_be_disabled_and_is_enforced_by_postgres() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, [definition({"type": "uuid"})])
        writer = await harness.container.get(RecordWriter)
        registry = await harness.container.get(Registry)
        first = await writer.create(OBJECT_KEY, {"name": "first"})
        second = await writer.create(OBJECT_KEY, {"name": "second"})
        async with harness.database.engine.begin() as connection:
            table = record_table(await registry.get(connection, OBJECT_KEY))
            statement = (
                table.update()
                .where(table.c.record_id == second.id)
                .values(generated=first.values["generated"])
            )
            with pytest.raises(IntegrityError):
                async with connection.begin_nested():
                    await connection.execute(statement)

        await apply_test_definitions(
            harness, [definition({"type": "uuid", "config": {"unique": False}})]
        )
        async with harness.database.engine.begin() as connection:
            await connection.execute(statement)
        reader = await harness.container.get(RecordReader)
        assert (await reader.get(OBJECT_KEY, second.id)).values[
            "generated"
        ] == first.values["generated"]

    run_identity_scenario(scenario)


def test_generated_draft_reserves_values_and_consumes_them_only_on_save() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(IUnitOfWork)
        sql_uow = await harness.container.get(SqlAlchemyUnitOfWork)
        configured = definition({"type": "auto_number", "config": {"start": 10}})
        fields = cast("dict[str, object]", configured["fields"])
        fields.update(
            {
                "recordCode": {"type": "uuid"},
                "serial": {
                    "type": "expression",
                    "config": {"source": "ROUND([@number]/3;2)", "start": 40},
                },
            }
        )
        await apply_test_definitions(harness, [configured])
        first, second, third = (UUID(int=11), UUID(int=12), UUID(int=13))

        async def reserve(record_id: UUID) -> tuple[dict[str, str], dict[str, str]]:
            model = await registry.get(sql_uow.session, OBJECT_KEY)
            return await writer.reserve_generated_draft(model, record_id, admin.id)

        a, b = await asyncio.gather(
            uow.execute(lambda: reserve(first)), uow.execute(lambda: reserve(second))
        )
        assert a == await uow.execute(lambda: reserve(first))
        assert {a[0]["generated"], b[0]["generated"]} == {"000010", "000011"}
        assert {a[1]["serial"], b[1]["serial"]} == {"40", "41"}
        assert a[0]["recordCode"] != b[0]["recordCode"]
        saved = await writer.create(
            OBJECT_KEY, {"name": "saved"}, actor_id=admin.id, record_id=second
        )
        assert saved.id == second
        assert saved.values["generated"] == b[0]["generated"]
        assert saved.values["recordCode"] == b[0]["recordCode"]
        assert str(saved.values["serial"]).rstrip("0") == (
            "13.33" if b[1]["serial"] == "40" else "13.67"
        )

        async def discard() -> None:
            model = await registry.get(sql_uow.session, OBJECT_KEY)
            await writer.discard_generated_draft(model, first, admin.id)

        await uow.execute(discard)
        assert (await reader.get(OBJECT_KEY, second)).id == second
        c = await uow.execute(lambda: reserve(third))
        assert c[0]["generated"] == "000012"
        assert c[1]["serial"] == "42"

    run_identity_scenario(scenario)


def test_expression_type_change_archives_values_and_keeps_raw_numbers() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        before = definition(
            {
                "type": "expression",
                "config": {
                    "tags": [
                        {"id": "prefix", "kind": "text", "text": "PRJ-"},
                        {"id": "number", "kind": "number"},
                    ]
                },
            }
        )
        await apply_test_definitions(harness, [before])
        active = await writer.create(OBJECT_KEY, {"name": "already saved"})
        archived = await writer.create(OBJECT_KEY, {"name": "in the trash"})
        await writer.delete(OBJECT_KEY, archived.id, archived.version)
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(IUnitOfWork)
        sql_uow = await harness.container.get(SqlAlchemyUnitOfWork)
        draft_id = uuid4()

        async def reserve() -> tuple[dict[str, str], dict[str, str]]:
            model = await registry.get(sql_uow.session, OBJECT_KEY)
            return await writer.reserve_generated_draft(model, draft_id, admin.id)

        draft = await uow.execute(reserve)
        assert draft[1] == {"generated": "3"}
        migrated = definition(
            {
                "type": "expression",
                "config": {
                    "source": "[@number]*2",
                    "archivePrevious": "generatedShortText",
                },
            }
        )
        cast("dict[str, object]", migrated["fields"])["generatedShortText"] = {
            "type": "short_text",
            "editability": "read_only",
            "api": {"write": False},
        }
        with actor_context(admin.id):
            await apply_test_definitions(harness, [migrated])
        assert await uow.execute(reserve) == draft
        saved_draft = await writer.create(
            OBJECT_KEY,
            {"name": "open at publication"},
            actor_id=admin.id,
            record_id=draft_id,
        )
        assert saved_draft.values["generated"] == 3 * 2
        newer = await writer.create(OBJECT_KEY, {"name": "new during rebuild"})
        assert newer.values["generated"] == 4 * 2
        host = await harness.container.get(WorkerHost)
        outcome = await next_job(host.once)
        if outcome.status != "succeeded":
            async with harness.database.engine.connect() as connection:
                failure = (
                    (
                        await connection.execute(
                            select(jobs).where(jobs.c.handler == "calculations.rebuild")
                        )
                    )
                    .mappings()
                    .one()
                )
            pytest.fail(str(failure["failure_code"]))
        updated = await reader.get(OBJECT_KEY, active.id)
        assert updated.values["generated"] == 1 * 2
        assert updated.values["generatedShortText"] == "PRJ-000001"
        async with harness.database.engine.connect() as connection:
            table = record_table(await registry.get(connection, OBJECT_KEY))
            deleted = (
                (
                    await connection.execute(
                        select(table).where(table.c.record_id == archived.id)
                    )
                )
                .mappings()
                .one()
            )
            assert deleted["generated"] == 2 * 2
            assert deleted["generatedShortText"] == "PRJ-000002"

    run_identity_scenario(scenario)
