"""Release migrations preserve owner data, metadata, layouts and credentials."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import select, text, update

from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.access.tables import ACCESS_SCHEMA_REVISION, access_tables
from mp_crm.orm.deployment import DeploymentSchema, storage_contract
from mp_crm.orm.deployment_state import (
    CONTRACTS,
    owner_service_contract,
    release_contract,
)
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.orm.presentation.tables import layouts, marker
from mp_crm.records.crm_task_root import with_calendar_deadline
from mp_crm.records.errors import RecordError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.storage import (
    generated_fill_identity_order_index,
    objects_table,
    record_table,
    trash_identity_expiry_index,
)
from tests.presentation_support import apply, create, document, layout
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def migrator(harness: IdentityHarness) -> DeploymentSchema:
    return DeploymentSchema(
        harness.database.engine,
        await harness.container.get(IdentitySchema),
        await harness.container.get(Registry),
    )


def test_install_never_resets_or_duplicates_existing_administrator() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = await harness.bootstrap()
        result = await (await harness.container.get(BootstrapAdministrator)).execute(
            email="different@example.com",
            display_name="Do not rename",
            password="",
            only_if_absent=True,
        )
        assert result.created is False
        assert result.user == original
        assert await harness.counts() == (1, 1)
        verifier = await harness.container.get(CredentialVerifier)
        assert await verifier.verify("admin@example.com", password_value()) == original

    run_identity_scenario(scenario)


async def storage_signature(connection: AsyncConnection) -> str:
    """Compare all physical service storage, not just the regression's two tables."""
    result = await connection.scalar(
        text(Path(__file__).with_name("service-storage.sql").read_text())
    )
    assert isinstance(result, str)
    return result


@pytest.mark.parametrize(
    "missing",
    [
        ("mp_calculation_lookup_state",),
        ("mp_calculation_pending",),
        ("mp_calculation_lookup_state", "mp_calculation_pending"),
        ("mp_registry_publication", "mp_field_editing"),
    ],
)
def test_upgrade_matches_clean_service_storage_and_preserves_owner_state(
    missing: tuple[str, ...],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = with_calendar_deadline(document())
        await apply(harness, source, layouts=(layout(),))
        row = await create(harness, admin.id, "Upgrade survivor")
        schema = await migrator(harness)
        assert await schema.migrate("1.4.2")
        async with harness.database.engine.begin() as connection:
            expected = await storage_signature(connection)
            metadata = (await connection.execute(select(objects_table))).all()
            saved_layouts = (await connection.execute(select(layouts))).all()
            for name in missing:
                await connection.execute(text(f'DROP TABLE "{name}"'))
            await connection.execute(
                text("ALTER TABLE mp_registry_object DROP COLUMN untitled_counter")
            )
            await connection.execute(
                text("ALTER TABLE record_identity DROP COLUMN created_by_user_id")
            )
            await connection.execute(
                text("ALTER TABLE record_identity DROP COLUMN updated_by_user_id")
            )
            await connection.execute(text("DROP INDEX ix_record_identity_active_order"))
            assert await storage_signature(connection) != expected
        assert await schema.migrate("1.4.3")
        assert not await schema.migrate("1.4.3")
        async with harness.database.engine.connect() as connection:
            assert await storage_signature(connection) == expected
            assert (await connection.execute(select(objects_table))).all() == metadata
            assert (await connection.execute(select(layouts))).all() == saved_layouts
        actual = await (await harness.container.get(RecordReader)).get(
            row.object_key, row.id
        )
        assert actual.values == row.values
        assert actual.version == row.version
        assert (
            await (await harness.container.get(CredentialVerifier)).verify(
                "admin@example.com", password_value()
            )
            is not None
        )
        # Saving a kanban layout must no longer fail the partial-registry preflight.
        await apply(
            harness, source, layouts=(layout(("name", "status"), kind="kanban"),)
        )

    run_identity_scenario(scenario)


def test_failed_upgrade_rolls_back_new_service_tables() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("DROP TABLE mp_calculation_lookup_state"))
            await connection.execute(text("DROP TABLE mp_calculation_pending"))
            await connection.execute(update(marker).values(revision=999))
            before = await storage_signature(connection)
        with pytest.raises(RecordError):
            await (await migrator(harness)).migrate("1.4.3")
        async with harness.database.engine.connect() as connection:
            assert await storage_signature(connection) == before
            assert (
                await connection.scalar(
                    text("SELECT to_regclass('mp_deployment_release')")
                )
                is None
            )

    run_identity_scenario(scenario)


def test_upgrade_preserves_custom_schema_layouts_records_and_login() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, with_calendar_deadline(document()), layouts=(layout(),))
        row = await create(harness, admin.id, "Release survivor")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            user, group, role = [
                await registry.get(connection, key) for key in ("User", "Group", "Role")
            ]
            tables = access_tables(
                record_table(user),
                record_table(group),
                record_table(role),
                objects_table,
            )
            original_layouts = (await connection.execute(select(layouts))).all()
            original_metadata = (await connection.execute(select(objects_table))).all()
        schema = await migrator(harness)
        assert await schema.migrate("1.0.0") is True
        assert await schema.migrate("1.0.1") is True
        assert await schema.migrate("1.0.1") is False
        async with harness.database.engine.connect() as connection:
            assert (await connection.execute(select(layouts))).all() == original_layouts
            assert (
                await connection.execute(select(objects_table))
            ).all() == original_metadata
            assert (
                await connection.scalar(select(tables.marker.c.schema_revision))
                == ACCESS_SCHEMA_REVISION
            )
        actual = await (await harness.container.get(RecordReader)).get(
            row.object_key, row.id
        )
        assert actual.id == row.id
        assert actual.version == row.version
        assert actual.values == row.values
        verifier = await harness.container.get(CredentialVerifier)
        assert await verifier.verify("admin@example.com", password_value()) is not None
        with pytest.raises(IdentitySchemaError, match="newer release"):
            await schema.migrate("1.0.0")

    run_identity_scenario(scenario)


@pytest.mark.parametrize("latest_column", ["owner", "child_default", "crm_options"])
def test_additive_board_defaults_upgrade_keeps_receipt_and_rejects_drift(
    *,
    latest_column: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration = await migrator(harness)
        await migration.migrate("1.5.1")
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text("ALTER TABLE mp_task_board_list DROP COLUMN auto_schedule_parents")
            )
            if latest_column != "crm_options":
                await connection.execute(
                    text("ALTER TABLE mp_task_board_list DROP COLUMN crm_options")
                )
            if latest_column == "owner":
                await connection.execute(
                    text(
                        "ALTER TABLE mp_task_board_list "
                        "DROP COLUMN default_child_type_id"
                    )
                )
            legacy = owner_service_contract(await connection.run_sync(storage_contract))
            await connection.execute(
                update(CONTRACTS)
                .where(CONTRACTS.c.version == "1.5.1")
                .values(service_contract=legacy)
            )
        assert (await migration.plan("1.5.1")).changed_tables == ("mp_task_board_list",)
        assert await migration.migrate("1.5.1") is False
        assert not (await migration.plan("1.5.1")).changed_tables
        async with harness.database.engine.begin() as connection:
            assert (
                await release_contract(connection, "1.5.1")
            ).service_contract == legacy
            await connection.execute(
                text("ALTER TABLE mp_task_board_list ADD COLUMN unrelated integer")
            )
        with pytest.raises(IdentitySchemaError, match="mp_task_board_list"):
            await migration.plan("1.5.1")

    run_identity_scenario(scenario, timeout=90)


@pytest.mark.parametrize("has_trash_index", [True, False])
def test_additive_generated_fill_index_keeps_receipt_and_rejects_drift(
    *, has_trash_index: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        version = "1.5.1"
        migration = await migrator(harness)
        await migration.migrate(version)
        async with harness.database.engine.begin() as connection:
            await connection.run_sync(generated_fill_identity_order_index.drop)
            if not has_trash_index:
                await connection.run_sync(trash_identity_expiry_index.drop)
            legacy = owner_service_contract(await connection.run_sync(storage_contract))
            await connection.execute(
                update(CONTRACTS)
                .where(CONTRACTS.c.version == version)
                .values(service_contract=legacy)
            )

        assert (await migration.plan(version)).changed_tables == ("record_identity",)
        assert await migration.migrate(version) is False
        assert not (await migration.plan(version)).changed_tables
        async with harness.database.engine.begin() as connection:
            assert (
                await release_contract(connection, version)
            ).service_contract == legacy
            await connection.execute(
                text("CREATE INDEX other_record_index ON record_identity (updated_at)")
            )
        with pytest.raises(IdentitySchemaError, match="record_identity"):
            await migration.plan(version)

    run_identity_scenario(scenario, timeout=90)
