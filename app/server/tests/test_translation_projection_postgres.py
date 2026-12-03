"""Narrow translation metadata preserves catalogue eligibility and current ACL."""

from __future__ import annotations

from datetime import UTC, datetime
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event, update

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.projection import project_translations
from mp_crm.core.configuration.public_resources import PublicResources
from mp_crm.core.configuration.translation_parameters import factory_message
from mp_crm.core.contracts import IUnitOfWork, NestedOperationFailedError
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.metadata.effective_catalogue import EffectiveCatalogue
from mp_crm.records.reader import RecordReader
from mp_crm.records.storage import identity_table
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions

if TYPE_CHECKING:
    from pathlib import Path

    import httpx
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.core.access.models import PermissionScope
    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = "/api/admin/configuration"
CONFIDENTIAL_LABEL = "Confidential salary"
ACCOUNT_READS_IN_TWO_TRANSACTIONS = 2


def translations() -> dict[str, object]:
    return {
        "en": {
            "common": {"ui.save": "Save"},
            "entities": {
                BUSINESS: {
                    "singular": "Entry",
                    "plural": "Entries",
                    "fields": {
                        "name": "Name",
                        "secret": CONFIDENTIAL_LABEL,
                        "owner": "Owner",
                        "group": "Group",
                        "retired": "Retired private label",
                        "nonApi": "API private label",
                        "uiHidden": "UI hidden label",
                    },
                },
                "User": {"singular": "Person", "fields": {"displayName": "Name"}},
                "Role": {"singular": "Role", "fields": {"name": "Name"}},
                "Group": {"singular": "Group", "fields": {"name": "Name"}},
            },
        },
    }


async def publish_fixture(
    client: httpx.AsyncClient, harness: IdentityHarness, tmp_path: Path
) -> Case:
    case = await setup_access_scenario(client, harness)
    document = business_definition()
    fields = cast("dict[str, dict[str, object]]", document["fields"])
    fields.update(
        {
            "owner": {"type": "relation"},
            "group": {"type": "relation"},
            "retired": {"type": "short_text"},
            "nonApi": {"type": "short_text", "api": {"read": False}},
            "uiHidden": {"type": "short_text", "hidden": True},
        },
    )
    document["relations"] = {
        "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
        "group": {"kind": "many_to_one", "sourceField": "group", "target": "Group"},
    }
    document["access"] = {"ownerField": "owner", "groupField": "group"}
    await apply_test_definitions(harness, [document])
    fields["retired"]["archived"] = True
    await apply_test_definitions(harness, [document])
    harness.settings.configuration_source_root = tmp_path
    exported = await client.get(ROOT + "/export")
    assert exported.status_code == HTTPStatus.OK, exported.text
    bundle = exported.json()["bundle"]
    bundle["translations"] = translations()
    planned = await client.post(
        ROOT + "/plan", json={"bundle": bundle}, headers=case.admin_headers
    )
    assert planned.status_code == HTTPStatus.OK, planned.text
    published = await client.post(
        ROOT + "/publish",
        headers=case.admin_headers,
        json={
            "bundle": bundle,
            "expectedRevision": planned.json()["baseRevision"],
            "expectedSourceDigest": planned.json()["sourceDigest"],
        },
    )
    assert published.status_code == HTTPStatus.OK, published.text
    return case


@pytest.mark.parametrize(
    "mode", ["administrator", "all", "own", "group", "reference_only"]
)
def test_narrow_translations_equal_full_projection_without_hidden_key_leaks(
    mode: str, tmp_path: Path
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await publish_fixture(client, harness, tmp_path)
        if mode == "reference_only":
            await permission_rules(
                harness, case, Permission("$admin.users", "read", "all")
            )
        else:
            scope = cast("PermissionScope", "all" if mode == "administrator" else mode)
            await permission_rules(
                harness,
                case,
                Permission(BUSINESS, "read", scope),
                Permission(BUSINESS, "read", "denied", "name"),
                Permission(BUSINESS, "read", "denied", "secret"),
            )
        await assign_test_role(harness, case)
        actor_id = case.admin_id if mode == "administrator" else case.member_id
        catalogue = await harness.container.get(EffectiveCatalogue)
        public = await harness.container.get(PublicResources)
        full = await catalogue.get(actor_id)
        expected = project_translations(
            translations(), "ru", cast("list[dict[str, object]]", full["objects"])
        )
        expected["common"] = {
            "ui.save": "Save",
            "ui.notificationPushTitle": "MP CRM",
            "ui.notificationPushBody": factory_message("ru", "notificationPushBody"),
        }
        with patch.object(
            AuthorizedMetadata,
            "project",
            side_effect=AssertionError("Full metadata projection"),
        ):
            actual = await public.translations(actor_id, "ru")
        assert actual == expected
        assert actual["locale"] == "en"
        assert "Retired private label" not in str(actual)
        assert "API private label" not in str(actual)
        entities = cast("dict[str, dict[str, object]]", actual["entities"])
        if mode == "reference_only":
            # A protected reference grant cannot expand plain catalogue eligibility.
            assert entities == {}
        else:
            assert "UI hidden label" in str(actual)
            assert entities[BUSINESS]["singular"] == "Entry"
            labels = cast("dict[str, str]", entities[BUSINESS]["fields"])
            assert labels["owner"] == "Owner"
            if mode != "administrator":
                assert "name" not in labels
                assert "secret" not in labels
                assert "Confidential salary" not in str(actual)
                assert "User" not in entities
                assert "Group" not in entities
            else:
                assert labels["secret"] == CONFIDENTIAL_LABEL
                assert "User" in entities
                metadata = await harness.container.get(AuthorizedMetadata)
                for complete in (
                    await metadata.get(actor_id, BUSINESS),
                    await metadata.self_profile(actor_id),
                ):
                    assert {
                        "valuesSchemas",
                        "relations",
                        "schemaRevision",
                        "ui",
                    } <= complete.keys()
                    descriptors = cast("list[dict[str, object]]", complete["fields"])
                    assert all("type" in descriptor for descriptor in descriptors)
        headers = case.admin_headers if mode == "administrator" else case.member_headers
        translated = await client.get("/api/ui/translations/ru", headers=headers)
        assert translated.status_code == HTTPStatus.OK, translated.text
        assert translated.json() == expected

    run_http_scenario(scenario)


def test_protected_reference_keeps_existing_field_grants(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await publish_fixture(client, harness, tmp_path)
        await permission_rules(
            harness,
            case,
            Permission("User", "read", "all"),
            Permission("User", "read", "denied", "displayName"),
            Permission("$admin.users", "read", "all"),
        )
        await assign_test_role(harness, case)
        catalogue = await harness.container.get(EffectiveCatalogue)
        public = await harness.container.get(PublicResources)
        full = await catalogue.get(case.member_id)
        expected = project_translations(
            translations(), "en", cast("list[dict[str, object]]", full["objects"])
        )
        expected["common"] = {
            "ui.save": "Save",
            "ui.notificationPushTitle": "MP CRM",
            "ui.notificationPushBody": "You have a new CRM notification.",
        }
        with patch.object(
            AuthorizedMetadata,
            "project",
            side_effect=AssertionError("Full metadata projection"),
        ):
            actual = await public.translations(case.member_id, "en")
        assert actual == expected
        # An already-eligible User retains the canonical administrative reference grant.
        assert actual["entities"] == {
            "User": {"singular": "Person", "fields": {"displayName": "Name"}}
        }

    run_http_scenario(scenario)


def test_catalogue_reuses_fenced_actor_and_keeps_full_default() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        catalogue = await harness.container.get(EffectiveCatalogue)
        uow = await harness.container.get(IUnitOfWork)
        reads: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement.startswith("SELECT") and '"record_User"' in statement:
                reads.append(statement)

        async def operation() -> None:
            full = await catalogue.get(case.member_id)
            narrow = await catalogue.get(case.member_id, projection="field_keys")
            objects = cast("list[dict[str, object]]", full["objects"])
            assert narrow == full | {
                "objects": [
                    {
                        "key": item["key"],
                        "fields": [
                            {"key": field["key"]}
                            for field in cast("list[dict[str, object]]", item["fields"])
                        ],
                    }
                    for item in objects
                ],
            }
            assert len(objects) == 1
            assert "valuesSchemas" in objects[0]

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            await uow.execute(operation, read=True)
            assert len(reads) == 1
            await uow.execute(operation, read=True)
            assert len(reads) == ACCOUNT_READS_IN_TWO_TRANSACTIONS
        finally:
            event.remove(engine, "before_cursor_execute", capture)

    run_http_scenario(scenario)


def test_catalogue_rechecks_policy_membership_and_account_in_same_uow() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        catalogue = await harness.container.get(EffectiveCatalogue)
        uow = await harness.container.get(IUnitOfWork)
        reader = await harness.container.get(RecordReader)
        people = await harness.container.get(UserAdministration)

        async def operation() -> None:
            first = await catalogue.get(case.member_id, projection="field_keys")
            assert first["objects"]
            await permission_rules(
                harness,
                case,
                Permission(BUSINESS, "read", "all"),
                Permission(BUSINESS, "read", "denied", "secret"),
            )
            hidden = await catalogue.get(case.member_id, projection="field_keys")
            assert "secret" not in str(hidden["objects"])
            await assign_test_role(harness, case, enabled=False)
            assert (await catalogue.get(case.member_id, projection="field_keys"))[
                "objects"
            ] == []
            await assign_test_role(harness, case)
            assert (await catalogue.get(case.member_id, projection="field_keys"))[
                "objects"
            ]
            member = await reader.get("User", case.member_id)
            await people.set_blocked(
                case.admin_id, member.id, member.version, blocked=True
            )
            with pytest.raises(AccessDeniedError):
                await catalogue.get(case.member_id, projection="field_keys")

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(operation)
        # Rejected nested reads roll back policy, bindings and blocked state.
        restored = await catalogue.get(case.member_id, projection="field_keys")
        assert "secret" in str(restored["objects"])

    run_http_scenario(scenario)


@pytest.mark.parametrize("state", ["missing", "deleted"])
def test_catalogue_and_translation_reject_inactive_account(state: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        actor_id = uuid4() if state == "missing" else case.member_id
        if state == "deleted":
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(identity_table)
                    .where(identity_table.c.id == actor_id)
                    .values(deleted_at=datetime.now(UTC))
                )
        catalogue = await harness.container.get(EffectiveCatalogue)
        public = await harness.container.get(PublicResources)
        with pytest.raises(AccessDeniedError):
            await catalogue.get(actor_id, projection="field_keys")
        with pytest.raises(AccessDeniedError):
            await catalogue.get(actor_id)
        with pytest.raises(AccessDeniedError):
            await public.translations(actor_id, "en")

    run_http_scenario(scenario)
