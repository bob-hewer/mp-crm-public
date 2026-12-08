"""Real writer, ACL, relation snapshots and HTTP option resolver acceptance."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.options.queries import OptionQueries
from mp_crm.orm.execution.tables import audit, events, jobs
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_available_options import document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBJECT = "OptionExample"


async def revision(harness: IdentityHarness, actor: UUID, key: str = OBJECT) -> str:
    async def operation() -> str:
        return (
            await (await harness.container.get(RecordAuthorization)).resolve(actor, key)
        ).model_revision

    return await (await harness.container.get(IUnitOfWork)).execute(
        operation, read=True
    )


async def effects(harness: IdentityHarness) -> tuple[int, ...]:
    async with harness.database.engine.connect() as connection:
        return tuple(
            [
                int(
                    (await connection.scalar(select(func.count()).select_from(table)))
                    or 0
                )
                for table in (audit, events, jobs)
            ]
        )


def test_option_rules_use_the_server_reserved_draft_on_resolve_and_save() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["serial"] = {
            "type": "auto_number",
            "config": {"start": 10, "digits": 3},
        }
        cast("dict[str, object]", fields["choice"]["config"])["optionRules"] = [
            {
                "conditions": [{"field": "serial", "op": "eq", "value": "010"}],
                "optionKeys": ["a"],
            },
            {"conditions": [], "optionKeys": ["b"]},
        ]
        await apply_test_definitions(harness, [source])
        model = await revision(harness, case.admin_id)
        record_id = str(uuid4())
        url = f"/api/records/{OBJECT}"
        reserved = await client.post(
            f"{url}/generated-draft",
            headers=case.admin_headers,
            json={"modelRevision": model, "recordId": record_id},
        )
        assert reserved.status_code == HTTPStatus.OK, reserved.text
        assert reserved.json()["values"]["serial"] == "010"
        resolve_url = f"/api/options/{OBJECT}/choice/resolve"
        body = {"modelRevision": model, "draftRecordId": record_id}
        options = await client.post(resolve_url, headers=case.admin_headers, json=body)
        assert options.status_code == HTTPStatus.OK, options.text
        assert [item["key"] for item in options.json()["items"]] == ["a"]
        forged = await client.post(
            resolve_url,
            headers=case.admin_headers,
            json={**body, "values": {"serial": "999"}},
        )
        assert forged.status_code == HTTPStatus.FORBIDDEN, forged.text
        saved = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "recordId": record_id,
                "values": {"name": "Reserved", "choice": "a"},
            },
        )
        assert saved.status_code == HTTPStatus.CREATED, saved.text
        assert saved.json()["values"]["serial"] == "010"

    run_http_scenario(scenario)


def test_writer_retains_unavailable_echo_and_rejects_new_assignments() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        source = document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        cast("dict[str, object]", fields["choices"]["config"])["optionRules"] = cast(
            "dict[str, object]", fields["choice"]["config"]
        )["optionRules"]
        await apply_test_definitions(harness, [source])
        commands = await harness.container.get(AuthorizedRecordCommands)
        created = await commands.create(
            actor.id,
            OBJECT,
            RecordCreate(
                await revision(harness, actor.id),
                {"name": "Candidate", "amount": 1, "choice": "a", "choices": ["a"]},
            ),
        )
        changed = await commands.update(
            actor.id,
            OBJECT,
            created.id,
            RecordPatch(
                created.version,
                created.model_revision,
                {"amount": 2, "choice": "a", "choices": ["a", "b"]},
            ),
        )
        assert changed.values["choices"] == ("a", "b")
        removed = await commands.update(
            actor.id,
            OBJECT,
            created.id,
            RecordPatch(
                changed.version,
                changed.model_revision,
                {"choice": None, "choices": ["b"]},
            ),
        )
        before = await effects(harness)
        writer = await harness.container.get(RecordWriter)
        with pytest.raises(OptionUnavailableError) as error:
            await writer.update(
                OBJECT,
                created.id,
                removed.version,
                {"name": "Must rollback", "choices": ["a", "b"]},
                actor_id=actor.id,
            )
        assert error.value.details == {"field": "choices", "optionKeys": ["a"]}
        assert await effects(harness) == before
        saved = await (await harness.container.get(RecordReader)).get(
            OBJECT, created.id
        )
        assert saved.version == removed.version
        assert saved.values["name"] == "Candidate"
        with pytest.raises(OptionUnavailableError):
            await commands.update(
                actor.id,
                OBJECT,
                created.id,
                RecordPatch(saved.version, removed.model_revision, {"choice": "a"}),
            )
        with pytest.raises(OptionUnavailableError):
            await commands.create(
                actor.id,
                OBJECT,
                RecordCreate(
                    created.model_revision,
                    {"name": "Invalid", "amount": 1, "choice": "b"},
                ),
            )
        options = await (await harness.container.get(OptionQueries)).resolve(
            actor.id,
            OBJECT,
            "choice",
            created.model_revision,
            {},
            created.id,
            saved.version,
        )
        assert [
            item["key"] for item in cast("list[dict[str, object]]", options["items"])
        ] == ["b"]
        assert options["dependencies"] == {
            "current": ["amount"],
            "persisted": [],
            "related": [],
        }

    run_identity_scenario(scenario)


def relation_documents() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": "OptionCustomer",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "limit": {"type": "integer"},
            },
        },
        {
            "formatVersion": 2,
            "key": OBJECT,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "amount": {"type": "integer"},
                "customer": {"type": "relation"},
                "choice": {"type": "enum", "config": {"options": ["a", "b"]}},
                "previous": {"type": "enum", "config": {"options": ["a", "b"]}},
            },
            "relations": {
                "customer": {
                    "kind": "many_to_one",
                    "sourceField": "customer",
                    "target": "OptionCustomer",
                }
            },
        },
    ]


async def related_setup(
    harness: IdentityHarness,
) -> tuple[UUID, RecordResult, RecordResult]:
    actor = await harness.bootstrap()
    sources = relation_documents()
    await apply_test_definitions(harness, sources)
    writer = await harness.container.get(RecordWriter)
    a = await writer.create(
        "OptionCustomer", {"name": "A", "limit": 10}, actor_id=actor.id
    )
    b = await writer.create(
        "OptionCustomer", {"name": "B", "limit": 20}, actor_id=actor.id
    )
    fields = cast("dict[str, dict[str, object]]", sources[1]["fields"])
    for field, input_name in (("choice", "current"), ("previous", "persisted")):
        cast("dict[str, object]", fields[field]["config"])["optionRules"] = [
            {
                "conditions": [
                    {
                        "field": "customer",
                        "op": "eq",
                        "value": {"objectKey": "OptionCustomer", "recordId": str(a.id)},
                    }
                ],
                "optionKeys": ["a"],
                "input": input_name,
            },
            {"conditions": [], "optionKeys": ["b"]},
        ]
    await apply_test_definitions(harness, sources)
    return actor.id, a, b


def test_current_and_persisted_relation_inputs_are_captured_before_composed_write() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, a, b = await related_setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        created = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor),
                {
                    "name": "Before",
                    "customer": str(a.id),
                    "choice": "a",
                    "previous": "b",
                },
            ),
        )
        # Current sees B; persisted input sees A before relation replacement.
        updated = await commands.update(
            actor,
            OBJECT,
            created.id,
            RecordPatch(
                created.version,
                created.model_revision,
                {"customer": str(b.id), "choice": "b", "previous": "a"},
            ),
        )
        assert updated.values["choice"] == "b"
        assert updated.values["previous"] == "a"
        queries = await harness.container.get(OptionQueries)
        result = await queries.resolve(
            actor,
            OBJECT,
            "previous",
            updated.model_revision,
            {"customer": str(a.id)},
            updated.id,
            updated.version,
        )
        assert [
            item["key"] for item in cast("list[dict[str, object]]", result["items"])
        ] == ["b"]
        cleared = await commands.update(
            actor,
            OBJECT,
            created.id,
            RecordPatch(updated.version, updated.model_revision, {"choice": None}),
        )
        before = await effects(harness)
        with pytest.raises(OptionUnavailableError):
            await commands.update(
                actor,
                OBJECT,
                created.id,
                RecordPatch(
                    cleared.version,
                    cleared.model_revision,
                    {"customer": str(a.id), "choice": "b", "previous": "b"},
                ),
            )
        assert await effects(harness) == before

    run_identity_scenario(scenario)


def test_option_http_and_metadata_hide_unreadable_rule_dependencies() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = business_definition()
        fields = cast("dict[str, object]", source["fields"])
        fields["choice"] = {
            "type": "enum",
            "config": {
                "options": ["a", "b"],
                "optionRules": [
                    {
                        "conditions": [
                            {
                                "field": "secret",
                                "op": "eq",
                                "value": "confidential operand",
                            }
                        ],
                        "optionKeys": ["a"],
                    }
                ],
            },
        }
        await apply_test_definitions(harness, [source])
        historical = await (await harness.container.get(RecordWriter)).create(
            BUSINESS,
            {"name": "Old selection", "secret": "confidential operand", "choice": "a"},
            actor_id=case.admin_id,
        )
        rejected = await client.patch(
            f"/api/records/{BUSINESS}/{historical.id}",
            headers=case.admin_headers,
            json={
                "modelRevision": await revision(harness, case.admin_id, BUSINESS),
                "expectedVersion": historical.version,
                "values": {"choice": "b", "name": "Rejected"},
            },
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, rejected.text
        assert rejected.json()["error"]["code"] == "OPTION_UNAVAILABLE"
        assert rejected.json()["error"]["details"] == {
            "validationMessage": {
                "key": "apiValidationOptionUnavailable",
                "values": [],
                "row": None,
                "field": "choice",
            },
            "field": "choice",
            "optionKeys": ["b"],
        }
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "create", "all"),
            Permission(BUSINESS, "update", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        metadata = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        assert "confidential operand" not in metadata.text
        assert '"field":"secret"' not in metadata.text
        field = next(
            item for item in metadata.json()["fields"] if item["key"] == "choice"
        )
        assert field["optionResolver"] is True
        assert field["optionsUnavailable"] is True
        assert "optionRules" not in field["config"]
        path = f"/api/options/{BUSINESS}/choice/resolve"
        denied = await client.post(
            path,
            headers=case.member_headers,
            json={"modelRevision": metadata.json()["modelRevision"], "values": {}},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        echoed = await client.patch(
            f"/api/records/{BUSINESS}/{historical.id}",
            headers=case.member_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "expectedVersion": historical.version,
                "values": {"name": "Retained selection", "choice": "a"},
            },
        )
        assert echoed.status_code == HTTPStatus.OK, echoed.text
        allowed_filter = await client.post(
            path,
            headers=case.member_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "purpose": "filter",
            },
        )
        assert allowed_filter.status_code == HTTPStatus.OK, allowed_filter.text
        assert {item["key"] for item in allowed_filter.json()["items"]} == {"a", "b"}
        invalid = await client.post(
            path, headers=case.member_headers, json={"modelRevision": "0" * 64}
        )
        assert invalid.status_code == HTTPStatus.CONFLICT
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "create", "all"),
            Permission(BUSINESS, "read", "denied", "choice"),
        )
        denied_field = await client.post(
            path,
            headers=case.member_headers,
            json={"modelRevision": await revision(harness, case.member_id, BUSINESS)},
        )
        assert denied_field.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
