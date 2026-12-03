"""Exercise backup restoration under an actual private database login."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.engine import make_url

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import Settings
from mp_crm.core.configuration.backup_archive import decode_archive, encode_archive
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.definition import Definition
from mp_crm.orm.backup_roles import (
    configure_restore_login,
    restore_role,
    restore_secret,
)
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from tests.test_database_roles_postgres import RoleHarness, denied, run_roles_scenario

if TYPE_CHECKING:
    from pathlib import Path

pytestmark = pytest.mark.integration


def _workflow_rows() -> tuple[str, bytes]:
    workflow_id, version_id = str(uuid4()), str(uuid4())
    changed_at = "2026-01-01T10:00:00+00:00"
    definition = Definition.model_validate(
        {
            "name": "Restored workflow",
            "trigger": {"kind": "pipeline_transition", "object_key": "RestoredItem"},
            "graph": {
                "nodes": [
                    {"id": "start", "label": "Start", "kind": "trigger"},
                    {"id": "end", "label": "Finish", "kind": "end"},
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
    )
    return version_id, pack_json(
        {
            f'mp_workflow/["{workflow_id}"]': {
                "id": workflow_id,
                "name": definition.name,
                "revision": 2,
                "draft_json": definition.model_dump_json(),
                "published_version_id": version_id,
                "updated_at": changed_at,
                "active": True,
                "activation_generation": 1,
            },
            f'mp_workflow_version/["{version_id}"]': {
                "id": version_id,
                "workflow_id": workflow_id,
                "definition_json": definition.model_dump_json(),
                "checksum": definition.checksum(),
                "created_at": changed_at,
            },
        }
    )


def test_private_restore_login_can_restore_without_granting_publisher_credentials(
    tmp_path: Path,
) -> None:
    async def scenario(h: RoleHarness) -> None:
        (tmp_path / "sources").mkdir()
        await h.install_runtime(tmp_path / "sources")
        admin = await h.owner.bootstrap()
        secret = restore_secret(tmp_path / "restore-key", create=True)
        role = restore_role(h.roles.publisher)
        async with h.owner.database.engine.begin() as conn:
            await conn.run_sync(configure_restore_login, h.roles, secret)
        url = make_url(h.owner.settings.database_url.get_secret_value()).set(
            username=role, password=secret
        )
        settings = Settings.model_validate(
            {
                "env": "test",
                "database_url": url.render_as_string(hide_password=False),
                "restore_publisher_role": h.roles.publisher,
                "configuration_source_root": tmp_path / "sources",
            }
        )
        container = create_container(settings)
        try:
            backup = await container.get(BackupAdministration)
            uow = await container.get(IUnitOfWork)
            key = "entity:RestoredItem"
            version_id, workflows = _workflow_rows()
            payload = encode_archive(
                {
                    key: pack_json(
                        {
                            "formatVersion": 2,
                            "key": "RestoredItem",
                            "titleField": "name",
                            "fields": {"name": {"type": "short_text"}},
                        }
                    ),
                    "workflows": workflows,
                }
            )
            await uow.execute(
                lambda: backup.process(
                    admin.id, payload, [key, "workflows"], {}, apply=True
                )
            )
            async with h.publisher.engine.begin() as conn:
                owner = await conn.scalar(
                    text(
                        "SELECT pg_get_userbyid(relowner) FROM pg_class "
                        "WHERE relname='record_RestoredItem' "
                        "AND relnamespace=current_schema()::regnamespace"
                    )
                )
                assert owner == h.roles.publisher
                assert (
                    await conn.scalar(
                        text("SELECT id::text FROM mp_workflow_version WHERE id=:id"),
                        {"id": version_id},
                    )
                    == version_id
                )
            record_id = str(uuid4())
            records = {
                "records:RestoredItem": pack_json(
                    {
                        record_id: {
                            "identity": {
                                "id": record_id,
                                "version": 1,
                                "created_at": "2026-01-01T10:00:00+00:00",
                                "updated_at": "2026-01-01T10:00:00+00:00",
                                "deleted_at": None,
                                "created_by_user_id": str(admin.id),
                                "updated_by_user_id": str(admin.id),
                            },
                            "values": {
                                "record_id": record_id,
                                "name": "Restored under role",
                            },
                            "relations": {},
                        }
                    }
                ),
                "preferences": pack_json(
                    {
                        f'mp_user_preference/["{admin.id}"]': {
                            "user_id": str(admin.id),
                            "version": 1,
                            "values_json": '{"theme":"dark"}',
                            "updated_at": "2026-01-01T10:00:00+00:00",
                        }
                    }
                ),
            }
            inserted = await uow.execute(
                lambda: backup.process(
                    admin.id, encode_archive(records), list(records), {}, apply=True
                )
            )
            assert inserted["changedRecords"] == 1
            restored = await uow.execute(
                lambda: backup.export(admin.id, ["preferences"]), read=True
            )
            restored_rows = json.loads(decode_archive(restored)["preferences"])
            assert json.loads(
                restored_rows[f'mp_user_preference/["{admin.id}"]']["values_json"]
            ) == {"theme": "dark"}
            complete = await uow.execute(lambda: backup.catalogue(admin.id))
            archive = await uow.execute(lambda: backup.export(admin.id, complete))
            result = await uow.execute(
                lambda: backup.process(admin.id, archive, None, {}, apply=True)
            )
            assert result["changedRecords"] == 0
            conflicts = cast("list[dict[str, object]]", result["conflicts"])
            assert any(row["section"] == key for row in conflicts)
            assert any(
                row["section"] == "records:RestoredItem"
                and row.get("duplicate") is True
                for row in conflicts
            )
            await denied(h.publisher, "SELECT password_hash FROM auth_credential")
        finally:
            await container.close()
            async with h.owner.database.engine.begin() as conn:
                quote = conn.dialect.identifier_preparer.quote_identifier
                await conn.execute(text(f"DROP OWNED BY {quote(role)}"))
                await conn.execute(text(f"DROP ROLE {quote(role)}"))

    run_roles_scenario(scenario)
