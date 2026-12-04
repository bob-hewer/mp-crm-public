"""Factory, applied instance and private settings compose under optimistic revision."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import select

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from mp_crm.orm.configuration.preference_defaults import write_instance_preferences
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.presentation.preference_repository import PreferenceRepository
from mp_crm.orm.presentation.prepared_preferences import PreparedPreferences
from mp_crm.orm.presentation.tables import preferences
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.presentation.preference_scopes import (
    effective_preferences,
    encode_preference_overrides,
    validate_instance_preferences,
)
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.presentation.preferences import DEFAULTS
from mp_crm.records.errors import RecordError, VersionConflictError
from mp_crm.records.registry import Registry
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_metadata_publication_postgres import setup

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness


def test_scopes_are_typed_and_legacy_full_snapshots_keep_private_choices() -> None:
    configured = DEFAULTS | {"theme": "dark"}
    legacy = DEFAULTS | {
        "records": {
            "Task": {
                "view": "kanban",
                "columns": ["name"],
                "kanbanFields": ["date"],
                "allDayHeight": 50,
            }
        }
    }
    values = effective_preferences(legacy, configured)
    assert values["theme"] == "dark"
    encoded = encode_preference_overrides(values, configured)
    assert encoded == {
        "scopes": {
            "objectViews": {"records": {"Task": {"view": "kanban"}}},
            "tables": {"records": {"Task": {"columns": ["name"]}}},
            "kanban": {"records": {"Task": {"kanbanFields": ["date"]}}},
            "calendar": {"records": {"Task": {"allDayHeight": 50}}},
        }
    }
    assert effective_preferences(encoded, configured) == values
    with pytest.raises(RecordError):
        effective_preferences(
            {"scopes": {"localization": {"theme": "light"}}}, configured
        )
    with pytest.raises(RecordError):
        validate_instance_preferences({"calendar": {"startHour": 23, "endHour": 1}})


@pytest.mark.integration
def test_instance_changes_fence_writers_and_reset_removes_database_override() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(UserPreferences)
        async with harness.database.engine.begin() as connection:
            await write_instance_preferences(
                connection, {"theme": "dark", "calendar": {"startHour": 9}}
            )
        inherited = await service.get(admin.id)
        assert inherited.values["theme"] == "dark"
        saved = await service.replace(
            admin.id, inherited.version, {"theme": "light", "language": "en"}
        )
        async with harness.database.engine.begin() as connection:
            assert json.loads(
                (
                    await connection.execute(select(preferences.c.values_json))
                ).scalar_one()
            ) == {
                "scopes": {
                    "global": {"theme": "light"},
                    "localization": {"language": "en"},
                }
            }
            await write_instance_preferences(
                connection, {"theme": "system", "calendar": {"startHour": 10}}
            )
        with pytest.raises(VersionConflictError):
            await service.replace(admin.id, saved.version, saved.values)
        updated = await service.get(admin.id)
        assert updated.values["theme"] == "light"
        reset = await service.replace(admin.id, updated.version, {"language": "en"})
        assert reset.values["theme"] == "system"
        async with harness.database.engine.begin() as connection:
            assert json.loads(
                (
                    await connection.execute(select(preferences.c.values_json))
                ).scalar_one()
            ) == {"scopes": {"localization": {"language": "en"}}}
            await write_instance_preferences(connection, {"theme": "dark"})
        assert (await service.get(admin.id)).values["theme"] == "dark"

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_instance_changes_refresh_private_prepared_entries_and_survive_rollback() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        backend, cache, store, _ = setup(harness)
        registry = Registry()
        registry.configure_metadata_cache(cache)
        await registry.warm(harness.database.engine)
        observer = PreparedPreferences(registry, harness.database.engine, cache, store)
        try:
            await observer.start()
            original = await observer.get(admin.id)
            assert original.values["language"] == "ru"
            async with harness.database.engine.begin() as connection:
                await write_instance_preferences(connection, {"language": "en"})
            await observer.refresh()
            changed = await observer.get(admin.id)
            assert changed.version > original.version
            assert changed.values["language"] == "en"
            async with harness.database.engine.connect() as connection:
                tx = await connection.begin()
                await write_instance_preferences(connection, {"language": "de"})
                await tx.rollback()
            await observer.refresh()
            assert await observer.get(admin.id) == changed
        finally:
            await observer.close()
            await registry.close()
            await backend.close()

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_restore_refreshes_prepared_theme_with_equal_versions() -> None:
    archive = b""
    sections = ["records:User", "preferences"]

    async def source(harness: IdentityHarness) -> None:
        nonlocal archive
        await harness.install_runtime()
        admin = await harness.bootstrap()
        service = await harness.container.get(UserPreferences)
        current = await service.get(admin.id)
        await service.replace(admin.id, current.version, {"theme": "dark"})
        backup = await harness.container.get(BackupAdministration)
        uow = await harness.container.get(IUnitOfWork)
        archive = await uow.execute(
            lambda: backup.export(admin.id, sections), read=True
        )

    async def target(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        service = await harness.container.get(UserPreferences)
        current = await service.get(admin.id)
        before = await service.replace(admin.id, current.version, {"theme": "light"})
        backend, cache, store, _ = setup(harness)
        registry = Registry()
        registry.configure_metadata_cache(cache)
        await registry.warm(harness.database.engine)
        owner = PreparedPreferences(registry, harness.database.engine, cache, store)
        repository = await harness.container.get(IPreferenceRepository)
        assert isinstance(repository, PreferenceRepository)
        repository.configure_prepared(owner)
        backup = await harness.container.get(BackupAdministration)
        uow = await harness.container.get(IUnitOfWork)
        try:
            # Restore spans multiple transactions. The publisher renews its short
            # readiness lease throughout the operation, as it does at startup.
            await owner.start()
            assert await owner.get(admin.id) == before
            discovery = await uow.execute(
                lambda: backup.process(admin.id, archive, sections, {}, apply=False),
                read=True,
            )
            approvals = {
                item["token"]: item["revision"]
                for item in cast("list[dict[str, str]]", discovery["conflicts"])
                if item["section"] == "preferences"
            }
            assert len(approvals) == 1
            await uow.execute(
                lambda: backup.process(admin.id, archive, sections, {}, apply=True)
            )
            assert await owner.get(admin.id) == before
            await uow.execute(
                lambda: backup.process(
                    admin.id, archive, sections, approvals, apply=True
                )
            )
            after = await owner.get(admin.id)
            assert after.version > before.version
            assert after.values["theme"] == "dark"
            replay = await uow.execute(
                lambda: backup.process(
                    admin.id, archive, sections, approvals, apply=True
                )
            )
            assert not any(
                item["section"] == "preferences"
                for item in cast("list[dict[str, str]]", replay["conflicts"])
            )
            assert await owner.get(admin.id) == after
        finally:
            await owner.close()
            await registry.close()
            await backend.close()

    run_identity_scenario(source)
    run_identity_scenario(target)


@pytest.mark.integration
def test_instance_digest_schedules_current_and_new_accounts_transactionally() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await write_instance_preferences(
                connection, {"taskCalendar": {"dailyDigest": True}}
            )
        users = await harness.container.get(UserAdministration)
        member = await users.create(
            admin.id,
            email="digest@example.com",
            display_name="Digest",
            password=password_value(),
        )
        async with harness.database.engine.begin() as connection:
            stored = (
                await connection.scalars(
                    select(jobs.c.dedupe_key).where(jobs.c.handler == "tasks.notify")
                )
            ).all()
        assert len(stored) == len({admin.id, member.id})
        assert any(str(admin.id) in key for key in stored)
        assert any(str(member.id) in key for key in stored)

    run_identity_scenario(scenario)
