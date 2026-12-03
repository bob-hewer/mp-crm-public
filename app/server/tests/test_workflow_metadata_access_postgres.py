"""Configuration readers must not inherit the workflow administration capability."""

import json
from typing import cast
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select

from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_database_roles_postgres import RoleHarness, run_roles_scenario
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario

pytestmark = pytest.mark.integration


def test_hidden_workflow_roundtrip_and_guessed_id_denial() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("$admin.settings", "read", "all"),
            Permission("$admin.settings", "update", "all"),
        )
        await assign_test_role(harness, case)
        workflows = await harness.container.get(WorkflowAdministration)
        config = await harness.container.get(ConfigurationAdministration)
        key = uuid4()
        await workflows.save(
            case.admin_id, key, 0, "Private authoring", {"private": "details"}
        )
        exported = await config.export(case.member_id)
        payload = cast("dict[str, object]", exported["bundle"])
        assert payload["workflows"] == []
        preview = await config.preview(case.member_id, payload)
        result = await config.publish(
            case.member_id,
            payload,
            expected_revision=str(exported["revision"]),
            expected_source_digest=str(preview["sourceDigest"]),
        )
        assert not result["changed"]
        document: dict[str, object] = {
            "id": str(key),
            "name": "Replacement",
            "draft": {},
        }
        with pytest.raises(IdentityAccessDeniedError):
            await config.preview(case.member_id, payload | {"workflows": [document]})
        with pytest.raises(IdentityAccessDeniedError):
            await config.save_resources(
                case.member_id,
                str(exported["revision"]),
                {f"workflows/{key}.json": document},
                frozenset(),
            )
        assert (await workflows.get(case.admin_id, key))["draft"] == {
            "private": "details"
        }

    run_http_scenario(scenario)


def test_publisher_can_save_drafts_without_runtime_activation_authority() -> None:
    async def scenario(case: RoleHarness) -> None:
        case.publisher_settings.configuration_source_root = (
            case.owner.settings.configuration_source_root
        )
        async with case.owner.database.engine.connect() as conn:
            owner = await Registry().get(conn, "User")
            actor = await conn.scalar(select(record_table(owner).c.record_id))
        assert actor is not None
        api = await case.publisher_container.get(WorkflowAdministration)
        saved = await api.save(actor, uuid4(), 0, "Restricted publisher", {})
        assert saved["publishedVersionId"] is None
        async with case.publisher.engine.connect() as conn:
            assert not await conn.scalar(
                select(
                    func.has_column_privilege(
                        "mp_workflow", "published_version_id", "UPDATE"
                    )
                )
            )
            assert not await conn.scalar(
                select(func.has_table_privilege("mp_workflow_version", "INSERT"))
            )
        async with case.runtime.engine.connect() as conn:
            assert not await conn.scalar(
                select(func.has_column_privilege("mp_workflow", "draft_json", "UPDATE"))
            )
            assert await conn.scalar(
                select(
                    func.has_column_privilege(
                        "mp_workflow", "published_version_id", "UPDATE"
                    )
                )
            )

    run_roles_scenario(scenario)


def test_upgrade_marker_recovers_next_rolled_back_publication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        uow = await harness.container.get(IUnitOfWork)
        repo = await harness.container.get(IConfigurationRepository)
        sources = await harness.container.get(ISourceArchive)
        current = await uow.execute(repo.export)
        await sources.recover(current)
        await uow.execute(lambda: repo.mark_source_digest("a" * 64))
        assert not (await service.load_on_start(upgrade=True))["changed"]
        marker = (await uow.execute(repo.resources))["sourceDigest"]
        assert marker == current.digest
        candidate = ConfigurationBundle.parse(
            current.payload() | {"preferences": {"theme": "dark"}}
        )
        await sources.prepare(current, candidate)
        await sources.recover_pending(str(marker))
        root = harness.settings.configuration_source_root
        assert root is not None
        assert not (root / ".publication.json").exists()
        assert (await service.export(admin.id))["revision"] == current.digest

    run_identity_scenario(scenario)


def test_legacy_selective_workflow_restore_updates_files_and_fences_old_editor() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        key = uuid4()
        workflows = await harness.container.get(WorkflowAdministration)
        uow = await harness.container.get(IUnitOfWork)
        backups = await harness.container.get(BackupAdministration)
        await workflows.save(actor.id, key, 0, "Original", {"name": "Original"})
        snapshot = await uow.execute(lambda: backups.export(actor.id, ["workflows"]))
        changed = await workflows.save(actor.id, key, 1, "Changed", {})
        report = await uow.execute(
            lambda: backups.process(actor.id, snapshot, None, {}, apply=False)
        )
        replacements = {
            str(item["token"]): str(item["revision"])
            for item in cast("list[dict[str, object]]", report["conflicts"])
        }
        await uow.execute(
            lambda: backups.process(actor.id, snapshot, None, replacements, apply=True)
        )
        restored = await workflows.get(actor.id, key)
        assert restored["draft"] == {"name": "Original"}
        assert int(str(restored["revision"])) > int(str(changed["revision"]))
        root = harness.settings.configuration_source_root
        assert root is not None
        doc = json.loads((root / "metadata" / "workflows" / f"{key}.json").read_bytes())
        assert doc["name"] == "Original"
        assert doc["draft"] == restored["draft"]

    run_identity_scenario(scenario)
