"""A durable applied proof shares the existing schema publication transaction."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event, func, select, text

from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.orm.deployment import DeploymentSchema
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, VersionConflictError
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.schema_plan import source_digest
from mp_crm.records.storage import SYSTEM_METADATA, fields_table, objects_table
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_schema_removal_notification_postgres import object_removal

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext
    from sqlalchemy.ext.asyncio import AsyncConnection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
KEPT = "KeptStampObject"
CHANGED = "ChangedStampObject"
PUBLICATION_TABLE = "mp_registry_publication"
INITIAL_GENERATION = 1


class ExpectedRollbackError(Exception):
    pass


def document(key: str, *, required: bool = True) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": required}},
    }


async def publish(
    harness: IdentityHarness,
    documents: tuple[dict[str, object], ...],
    *,
    publication: PublicationOptions | None = None,
) -> None:
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection,
            [parse_definition(item) for item in documents],
            publication=publication,
        )


async def checked_stamp(
    harness: IdentityHarness,
    connection: AsyncConnection | None = None,
) -> AppliedPublicationStamp:
    if connection is None:
        async with harness.database.engine.connect() as owned:
            return await checked_stamp(harness, owned)
    registry = await harness.container.get(Registry)
    stamp = await registry.publication_stamp(connection)
    assert isinstance(stamp, AppliedPublicationStamp)
    domain = applied_domain(await registry.all(connection))
    assert stamp.source_revision == domain.source_revision
    assert stamp.identity_revision == domain.identity_revision
    return stamp


async def migrator(harness: IdentityHarness) -> DeploymentSchema:
    return DeploymentSchema(
        harness.database.engine,
        await harness.container.get(IdentitySchema),
        await harness.container.get(Registry),
    )


def test_fresh_install_has_one_complete_stamp_and_idempotent_system_install() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = await checked_stamp(harness)
        assert original.generation == 1
        assert original.format_version == 1
        assert PUBLICATION_TABLE not in SYSTEM_METADATA.tables
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    text("SELECT count(*) FROM mp_registry_publication")
                )
                == 1
            )
        assert await (await harness.container.get(IdentitySchema)).apply() is False
        assert await checked_stamp(harness) == original
        applier = await harness.container.get(SchemaApplier)
        assert await applier.upgrade_system_fields() == []
        assert await checked_stamp(harness) == original

    run_identity_scenario(scenario)


def test_partial_publication_has_full_proof_and_noop_and_aba_generations() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (document(KEPT), document(CHANGED)))
        original = await checked_stamp(harness)
        await publish(harness, (document(CHANGED),))
        assert await checked_stamp(harness) == original
        await publish(harness, (document(CHANGED, required=False),))
        changed = await checked_stamp(harness)
        assert changed.generation == original.generation + 1
        assert changed.source_revision != original.source_revision
        assert changed.identity_revision == original.identity_revision
        assert changed.source_revision != source_digest(
            [parse_definition(document(CHANGED, required=False))]
        )
        await publish(harness, (document(CHANGED),))
        restored = await checked_stamp(harness)
        assert restored.generation == original.generation + 2
        assert restored.source_revision == original.source_revision
        assert restored.identity_revision == original.identity_revision

    run_identity_scenario(scenario)


def test_pure_removal_and_same_source_recreation_bind_new_uuid() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (document(KEPT), document(CHANGED)))
        original = await checked_stamp(harness)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            removed = await registry.get(connection, CHANGED)
            removals = object_removal(await registry.all(connection), CHANGED)
        await publish(
            harness,
            (document(KEPT),),
            publication=PublicationOptions(
                removals=removals,
            ),
        )
        deleted = await checked_stamp(harness)
        assert deleted.generation == original.generation + 1
        assert deleted.source_revision != original.source_revision
        assert deleted.identity_revision != original.identity_revision
        await publish(harness, (document(CHANGED),))
        recreated = await checked_stamp(harness)
        assert recreated.generation == original.generation + 2
        assert recreated.source_revision == original.source_revision
        assert recreated.identity_revision != original.identity_revision
        async with harness.database.engine.connect() as connection:
            assert (await registry.get(connection, CHANGED)).id != removed.id

    run_identity_scenario(scenario)


def test_outer_rollback_and_failed_publication_preserve_committed_stamp() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (document(CHANGED),))
        original = await checked_stamp(harness)
        applier = await harness.container.get(SchemaApplier)

        async def aborted() -> None:
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection,
                    [parse_definition(document(CHANGED, required=False))],
                )
                pending = await checked_stamp(harness, connection)
                assert pending.generation == original.generation + 1
                raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await aborted()
        assert await checked_stamp(harness) == original
        with pytest.raises(VersionConflictError):
            await publish(
                harness,
                (document(CHANGED, required=False),),
                publication=PublicationOptions(expected_revision="0" * 64),
            )
        assert await checked_stamp(harness) == original

    run_identity_scenario(scenario)


def test_concurrent_publishers_serialize_full_domain_and_generation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = await checked_stamp(harness)
        await asyncio.gather(
            publish(harness, (document(KEPT),)),
            publish(harness, (document(CHANGED),)),
        )
        committed = await checked_stamp(harness)
        assert committed.generation == original.generation + 2
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            keys = {item.key for item in await registry.all(connection)}
            assert {KEPT, CHANGED} <= keys

    run_identity_scenario(scenario)


@pytest.mark.parametrize("drop_table", [False, True])
def test_existing_upgrade_backfills_without_republishing_owner_state(
    *,
    drop_table: bool,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await publish(harness, (document(CHANGED, required=False),))
        original = await checked_stamp(harness)
        migration = await migrator(harness)
        assert await migration.migrate("1.0.0") is True
        async with harness.database.engine.begin() as connection:
            objects = (await connection.execute(select(objects_table))).all()
            fields = (await connection.execute(select(fields_table))).all()
            statement = (
                "DROP TABLE mp_registry_publication"
                if drop_table
                else "DELETE FROM mp_registry_publication"
            )
            await connection.execute(text(statement))
        assert await migration.migrate("1.0.0") is False
        initialized = await checked_stamp(harness)
        assert initialized.generation == 1
        assert initialized.source_revision == original.source_revision
        assert initialized.identity_revision == original.identity_revision
        assert await migration.migrate("1.0.1") is True
        assert await checked_stamp(harness) == initialized
        async with harness.database.engine.connect() as connection:
            assert (await connection.execute(select(objects_table))).all() == objects
            assert (await connection.execute(select(fields_table))).all() == fields
        verifier = await harness.container.get(CredentialVerifier)
        assert await verifier.verify("admin@example.com", password_value()) == admin

    run_identity_scenario(scenario)


def test_changed_publication_upgrades_existing_marker_before_advancing() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (document(CHANGED),))
        original = await checked_stamp(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("DROP TABLE mp_registry_publication"))
        await publish(harness, (document(CHANGED, required=False),))
        actual = await checked_stamp(harness)
        assert actual.generation == INITIAL_GENERATION + 1
        assert actual.source_revision != original.source_revision
        assert actual.identity_revision == original.identity_revision

    run_identity_scenario(scenario)


def test_explicit_noop_system_upgrade_backfills_existing_marker() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = await checked_stamp(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("DROP TABLE mp_registry_publication"))
        applier = await harness.container.get(SchemaApplier)
        assert await applier.upgrade_system_fields() == []
        assert await checked_stamp(harness) == original

    run_identity_scenario(scenario)


def test_missing_stamp_read_falls_back_without_initializing_storage() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("DROP TABLE mp_registry_publication"))
        statements: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _executemany: bool,  # noqa: FBT001 - SQLAlchemy event contract
        ) -> None:
            statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            registry = await harness.container.get(Registry)
            async with harness.database.engine.connect() as connection:
                assert await registry.publication_stamp(connection) is None
                assert (await registry.get(connection, "User")).key == "User"
                assert (
                    await connection.scalar(select(func.to_regclass(PUBLICATION_TABLE)))
                    is None
                )
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert not any(
            statement.lstrip()
            .upper()
            .startswith(("CREATE", "ALTER", "INSERT", "UPDATE"))
            for statement in statements
        )

    run_identity_scenario(scenario)


def test_forged_stamp_blocks_writer_without_overwriting_marker() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (document(CHANGED),))
        original = await checked_stamp(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text("UPDATE mp_registry_publication SET source_revision = :revision"),
                {"revision": "0" * 64},
            )
        with pytest.raises(DefinitionError, match="publication"):
            await publish(harness, (document(CHANGED, required=False),))
        with pytest.raises(DefinitionError, match="publication"):
            await (await migrator(harness)).migrate("1.0.1")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            stored = await registry.publication_stamp(connection)
            assert stored is not None
            assert stored.source_revision == "0" * 64
            assert stored.generation == original.generation
            assert (await registry.get(connection, CHANGED)).fields[0].required

    run_identity_scenario(scenario)


@pytest.mark.parametrize("damage", ["shape", "multiple", "format"])
def test_invalid_marker_reader_falls_back_and_writer_never_resets(damage: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = await checked_stamp(harness)
        async with harness.database.engine.begin() as connection:
            if damage == "format":
                await connection.execute(
                    text(
                        "ALTER TABLE mp_registry_publication "
                        "DROP CONSTRAINT ck_registry_publication_format"
                    )
                )
                await connection.execute(
                    text("UPDATE mp_registry_publication SET format_version = 999")
                )
            else:
                await connection.execute(text("DROP TABLE mp_registry_publication"))
                identity = (
                    ", identity_revision varchar(64) NOT NULL"
                    if damage == "multiple"
                    else ""
                )
                await connection.execute(
                    text(
                        "CREATE TABLE mp_registry_publication ("
                        "singleton boolean NOT NULL, format_version integer NOT NULL, "
                        "generation bigint NOT NULL, "
                        "source_revision varchar(64) NOT NULL" + identity + ")"
                    )
                )
                values: dict[str, object] = {"source": original.source_revision}
                if damage == "multiple":
                    values["identity"] = original.identity_revision
                statement = text(
                    "INSERT INTO mp_registry_publication "
                    "VALUES (true, 1, 1, :source, :identity)"
                    if damage == "multiple"
                    else "INSERT INTO mp_registry_publication "
                    "VALUES (true, 1, 1, :source)"
                )
                await connection.execute(statement, values)
                if damage == "multiple":
                    await connection.execute(statement, values)
            unchanged = (
                await connection.execute(text("SELECT * FROM mp_registry_publication"))
            ).all()
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            assert await registry.publication_stamp(connection) is None
            assert (await registry.get(connection, "User")).key == "User"
        async with harness.database.engine.connect() as connection:
            with pytest.raises(DefinitionError, match="publication"):
                await registry.publication_stamp(connection, strict=True)
        with pytest.raises(DefinitionError, match="publication"):
            await (await migrator(harness)).migrate("1.0.1")
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(text("SELECT * FROM mp_registry_publication"))
            ).all() == unchanged

    run_identity_scenario(scenario)
