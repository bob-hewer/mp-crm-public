"""Saved untitled titles use one object-local, transaction-safe sequence."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import select

from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import objects_table
from mp_crm.records.writer import RecordWriter
from tests.replay_support import replay_key
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
AFTER_GAPS = 8
AFTER_CONCURRENT = 10
AFTER_FIRST_CLEAR = 2
AFTER_CONCURRENT_CLEAR = 4


def test_generated_title_reads_metadata_translation_for_create_and_clear() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": "UntitledOverride",
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text"}},
                }
            ],
        )
        config = await harness.container.get(ConfigurationAdministration)
        bundle = cast("dict[str, object]", (await config.export(admin.id))["bundle"])
        dictionary = cast("dict[str, dict[str, object]]", bundle["translations"])
        russian = dictionary.setdefault("ru", {"common": {}, "entities": {}})
        cast("dict[str, str]", russian["common"])["ui.recordUntitledTitle"] = (
            "Запись № {value1}"
        )
        plan = await config.preview(admin.id, bundle)
        await config.publish(
            admin.id,
            bundle,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
        writer = await harness.container.get(RecordWriter)
        row = await writer.create("UntitledOverride", {}, title_locale="ru")
        assert row.values["name"] == "Запись № 01"
        changed = await writer.update(
            "UntitledOverride", row.id, row.version, {"name": None}, title_locale="ru"
        )
        assert changed.values["name"] == "Запись № 02"

    run_identity_scenario(scenario)


def test_cleared_saved_title_allocates_atomically_and_respects_required_fields() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": required},
                        "flag": {"type": "boolean", "defaultValue": False},
                    },
                }
                for key, required in [("ClearedTitle", False), ("RequiredTitle", True)]
            ],
        )
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create("ClearedTitle", {"name": "Named"})
        first = await writer.update(
            "ClearedTitle", row.id, row.version, {"name": None}, title_locale="ru"
        )
        assert first.values["name"] == "Без имени-01"
        with pytest.raises(VersionConflictError):
            await writer.update("ClearedTitle", row.id, row.version, {"name": ""})
        assert await reader.next_untitled_number("ClearedTitle") == AFTER_FIRST_CLEAR
        uow = await harness.container.get(IUnitOfWork)

        async def rollback() -> None:
            await writer.update("ClearedTitle", first.id, first.version, {"name": ""})
            message = "abort title clearing"
            raise ValueError(message)

        with pytest.raises(ValueError, match="abort title clearing"):
            await uow.execute(rollback)
        assert (await reader.get("ClearedTitle", first.id)).values[
            "name"
        ] == "Без имени-01"
        assert await reader.next_untitled_number("ClearedTitle") == AFTER_FIRST_CLEAR
        other = await writer.create("ClearedTitle", {"name": "Other"})
        cleared = await asyncio.gather(
            writer.update(
                "ClearedTitle", first.id, first.version, {"name": ""}, title_locale="ru"
            ),
            writer.update("ClearedTitle", other.id, other.version, {"name": None}),
        )
        titles = [str(record.values["name"]) for record in cleared]
        assert {int(title.rsplit("-", 1)[1]) for title in titles} == {2, 3}
        assert titles[0].startswith("Без имени-")
        assert titles[1].startswith("Untitled-")
        await writer.update(
            "ClearedTitle", cleared[0].id, cleared[0].version, {"flag": True}
        )
        assert (
            await reader.next_untitled_number("ClearedTitle") == AFTER_CONCURRENT_CLEAR
        )
        required = await writer.create("RequiredTitle", {"name": "Required"})
        with pytest.raises(ValueValidationError):
            await writer.update(
                "RequiredTitle", required.id, required.version, {"name": ""}
            )
        assert await reader.next_untitled_number("RequiredTitle") == 1

    run_identity_scenario(scenario)


def test_saved_names_gaps_locales_concurrency_and_rollback() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(
                        {
                            "formatVersion": 2,
                            "key": key,
                            "titleField": "name",
                            "fields": {
                                "name": {"type": "short_text", "required": required},
                                "flag": {"type": "boolean", "defaultValue": False},
                            },
                        }
                    )
                    for key, required in [
                        ("UntitledCase", False),
                        ("RequiredCase", True),
                    ]
                ],
            )
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        assert await reader.next_untitled_number("UntitledCase") == 1
        first = await writer.create("UntitledCase", {}, title_locale="ru")
        assert first.values["name"] == "Без имени-01"
        for number in range(2, AFTER_GAPS):
            row = await writer.create("UntitledCase", {}, title_locale="ru")
            if number in {3, 4}:
                await writer.delete("UntitledCase", row.id, row.version)
        assert await reader.next_untitled_number("UntitledCase") == AFTER_GAPS
        await writer.update(
            "UntitledCase", first.id, first.version, {"name": "Renamed"}
        )
        assert await reader.next_untitled_number("UntitledCase") == AFTER_GAPS
        explicit = await writer.create("UntitledCase", {"name": "Actual name"})
        assert explicit.values["name"] == "Actual name"
        assert await reader.next_untitled_number("UntitledCase") == AFTER_GAPS

        async def create(locale: str) -> str:
            row = await writer.create("UntitledCase", {"name": ""}, title_locale=locale)
            return str(row.values["name"])

        titles = await asyncio.gather(create("ru"), create("en"))
        assert {int(title.rsplit("-", 1)[1]) for title in titles} == {8, 9}
        assert titles[0].startswith("Без имени-")
        assert titles[1].startswith("Untitled-")
        assert await reader.next_untitled_number("UntitledCase") == AFTER_CONCURRENT
        uow = await harness.container.get(IUnitOfWork)

        async def rollback() -> None:
            await writer.create("UntitledCase", {}, title_locale="ru")
            message = "abort creation"
            raise ValueError(message)

        with pytest.raises(ValueError, match="abort creation"):
            await uow.execute(rollback)
        assert await reader.next_untitled_number("UntitledCase") == AFTER_CONCURRENT
        assert (await writer.create("UntitledCase", {})).values["name"] == "Untitled-10"
        await applier.upgrade_system_fields()
        assert await reader.next_untitled_number("UntitledCase") == AFTER_CONCURRENT + 1
        with pytest.raises(ValueValidationError, match="Required field"):
            await writer.create("RequiredCase", {})
        with pytest.raises(ValueValidationError):
            await writer.create("RequiredCase", {"name": ""})
        with pytest.raises(ValueValidationError):
            await writer.create("RequiredCase", {}, required_fields=frozenset())
        assert await reader.list("RequiredCase", 10, 0) == []

    run_identity_scenario(scenario)


def test_http_preview_acl_localized_create_and_idempotent_retry() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(
                        {
                            "formatVersion": 2,
                            "key": "UntitledHttp",
                            "titleField": "name",
                            "fields": {"name": {"type": "short_text"}},
                        }
                    )
                ],
            )
        url = "/api/records/UntitledHttp"
        denied = await client.get(
            f"{url}/creation-title-number", headers=case.member_headers
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        preview = await client.get(f"{url}/creation-title-number")
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json() == {"number": 1}
        metadata = (await client.get("/api/metadata/objects/UntitledHttp")).json()
        payload: dict[str, object] = {
            "modelRevision": metadata["modelRevision"],
            "values": {},
            "titleLocale": "ru",
        }
        headers = {
            **case.admin_headers,
            "Idempotency-Key": replay_key("untitled-http-retry"),
        }
        created = await client.post(url, headers=headers, json=payload)
        assert created.status_code == HTTPStatus.CREATED, created.text
        assert created.json()["values"]["name"] == "Без имени-01"
        retry = await client.post(url, headers=headers, json=payload)
        assert retry.json()["id"] == created.json()["id"]
        assert (await client.get(f"{url}/creation-title-number")).json() == {
            "number": 2
        }
        conflict = await client.post(
            url, headers=headers, json={**payload, "titleLocale": "en"}
        )
        assert conflict.status_code == HTTPStatus.CONFLICT
        record_url = f"{url}/{created.json()['id']}"
        edit_preview = f"{url}/creation-title-number?recordId={created.json()['id']}"
        assert (
            await client.get(edit_preview, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        await permission_rules(
            harness,
            case,
            Permission("UntitledHttp", "read", "all"),
            Permission("UntitledHttp", "update", "all"),
        )
        await assign_test_role(harness, case)
        assert (await client.get(edit_preview, headers=case.member_headers)).json() == {
            "number": 2
        }
        assert (
            await client.get(
                f"{url}/creation-title-number", headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        cleared = await client.patch(
            record_url,
            headers=case.member_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "expectedVersion": created.json()["version"],
                "values": {"name": None},
                "titleLocale": "ru",
            },
        )
        assert cleared.status_code == HTTPStatus.OK, cleared.text
        assert cleared.json()["values"]["name"] == "Без имени-02"
        assert (await client.get(edit_preview, headers=case.member_headers)).json() == {
            "number": 3
        }
        user_number = await client.get("/api/records/User/creation-title-number")
        assert user_number.status_code == HTTPStatus.OK, user_number.text
        assert user_number.json() == {"number": 1}
        invited = await client.post(
            "/api/iam/invitations",
            headers=case.admin_headers,
            json={"email": "unnamed@example.test", "values": {}, "titleLocale": "ru"},
        )
        assert invited.status_code == HTTPStatus.CREATED, invited.text
        assert invited.json()["user"]["values"]["displayName"] == "Без имени-01"
        assert (await client.get("/api/records/User/creation-title-number")).json() == {
            "number": 2
        }
        profile = await client.patch(
            f"/api/iam/users/{invited.json()['user']['id']}",
            headers=case.admin_headers,
            json={
                "expectedVersion": invited.json()["user"]["version"],
                "values": {"displayName": None},
                "titleLocale": "ru",
            },
        )
        assert profile.status_code == HTTPStatus.OK, profile.text
        assert profile.json()["values"]["displayName"] == "Без имени-02"

    run_http_scenario(scenario)


def test_upgrade_adds_counter_without_republishing_existing_records() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await connection.exec_driver_sql(
                "ALTER TABLE mp_registry_object DROP COLUMN untitled_counter"
            )
        applier = await harness.container.get(SchemaApplier)
        assert await applier.upgrade_system_fields() == []
        assert await applier.upgrade_system_fields() == []
        reader = await harness.container.get(RecordReader)
        saved = await reader.get("User", user.id)
        assert saved == user
        assert await reader.next_untitled_number("User") == 1

    run_identity_scenario(scenario)


def test_computed_title_uses_calculation_without_allocating_a_name() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": "ComputedTitle",
                    "titleField": "name",
                    "fields": {
                        "source": {"type": "short_text"},
                        "name": {
                            "type": "short_text",
                            "formula": {"enabled": True, "expression": "upper(source)"},
                        },
                    },
                }
            ],
        )
        writer = await harness.container.get(RecordWriter)
        row = await writer.create("ComputedTitle", {"source": "calculated"})
        assert row.values["name"] == "CALCULATED"
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(objects_table.c.untitled_counter).where(
                        objects_table.c.key == "ComputedTitle"
                    )
                )
                == 0
            )

    run_identity_scenario(scenario)
