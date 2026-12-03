"""Regression coverage for field edits, initial owner and inverse editability."""

from __future__ import annotations

from dataclasses import replace
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import Permission
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_relations_postgres import create_test_record
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    import httpx

    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

KEY = "AuditMutation"
TARGET = "AuditTarget"
SCALAR_CLEARS: tuple[tuple[dict[str, object], dict[str, object]], ...] = (
    ({"labels": []}, {"labels": []}),
    ({"labels": None}, {"labels": []}),
    ({"notes": None}, {"notes": None}),
    ({"notes": ""}, {"notes": None}),
)


def definition(*, required_owner: bool = False) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": KEY,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "notes": {"type": "short_text"},
            "labels": {"type": "string_array"},
            "count": {"type": "integer"},
            "flag": {"type": "boolean"},
            "owner": {"type": "relation", "required": required_owner},
            "tags": {"type": "relation_many"},
            "single": {"type": "relation"},
        },
        "relations": {
            "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
            "tags": {
                "kind": "many_to_many",
                "sourceField": "tags",
                "target": TARGET,
                "targetField": "tasks",
            },
            "single": {
                "kind": "many_to_one",
                "sourceField": "single",
                "target": TARGET,
            },
        },
        "access": {"ownerField": "owner"},
    }


async def prepare(
    client: httpx.AsyncClient,
    harness: IdentityHarness,
    *,
    required_owner: bool = False,
    inverse: str = "editable",
) -> Case:
    case = await setup_access_scenario(client, harness)
    applier = await harness.container.get(SchemaApplier)
    target = {
        "formatVersion": 2,
        "key": TARGET,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "tasks": {"type": "relation_many", "editability": inverse},
        },
    }
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection,
            [
                parse_definition(definition(required_owner=required_owner)),
                parse_definition(target),
            ],
        )
    return case


async def grant(
    harness: IdentityHarness, case: Case, *extra: Permission, own: bool = False
) -> None:
    await permission_rules(
        harness,
        case,
        *(
            Permission(KEY, action, "own" if own else "all")
            for action in ("read", "create", "update", "relate")
        ),
        *(
            Permission(TARGET, action, "all")
            for action in ("read", "create", "update", "relate")
        ),
        Permission("User", "read", "all"),
        *extra,
    )
    await assign_test_role(harness, case)


@pytest.mark.parametrize(
    ("kind", "value"),
    [
        ("short_text", None),
        ("short_text", ""),
        ("string_array", []),
        ("multi_enum", []),
        ("multi_url", []),
        ("relation_many", []),
        ("relation", None),
        ("integer", 0),
        ("boolean", False),
        ("short_text", "text"),
        ("string_array", ["one"]),
    ],
)
@pytest.mark.parametrize("editable", [False, True])
def test_clears_and_nonempty_values_require_field_edit(
    kind: str, value: object, *, editable: bool
) -> None:
    model = parse_definition(definition())
    model = replace(
        model,
        fields=tuple(
            replace(field, type=kind) if field.key == "notes" else field
            for field in model.fields
        ),
    )
    decision = RecordDecision(
        model,
        crm_policy(
            1,
            (
                Permission(KEY, "read", "all"),
                Permission(KEY, "update", "all"),
                Permission(KEY, "delete", "denied"),
                Permission(KEY, "update", "all" if editable else "denied", "notes"),
            ),
        ),
    )
    decision.validate_values({}, "update")
    if not editable:
        with pytest.raises(AccessDeniedError):
            decision.validate_values({"notes": value}, "update")
    else:
        decision.validate_values({"notes": value}, "update")


@pytest.mark.integration
def test_patch_and_delta_clear_with_edit_but_without_record_delete() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare(client, harness)
        first = await create_test_record(client, case, TARGET)
        second = await create_test_record(client, case, TARGET)
        record = await create_test_record(
            client,
            case,
            KEY,
            tags=[first["id"], second["id"]],
            single=first["id"],
            labels=["keep"],
            notes="keep",
            count=5,
            flag=True,
        )
        await grant(
            harness,
            case,
            *(
                Permission(KEY, "update", "denied", field)
                for field in ("tags", "single", "labels", "notes", "count", "flag")
            ),
        )
        path = f"/api/records/{KEY}/{record['id']}"

        async def current() -> dict[str, object]:
            response = await client.get(path, headers=case.member_headers)
            assert response.status_code == HTTPStatus.OK, response.text
            return cast("dict[str, object]", response.json())

        async def delta(
            field: str, operation: str, target_id: str | None
        ) -> httpx.Response:
            state = await current()
            return await client.post(
                f"/api/relations/{KEY}/{field}/{operation}",
                headers=case.member_headers,
                json={
                    "anchor": {"objectKey": KEY, "recordId": record["id"]},
                    "target": None
                    if target_id is None
                    else {"objectKey": TARGET, "recordId": target_id},
                    "expectedVersion": state["version"],
                    "modelRevision": state["modelRevision"],
                    "direction": "forward",
                },
            )

        before = await current()
        empty_updates: tuple[dict[str, object], ...] = (
            {"labels": []},
            {"labels": None},
            {"notes": None},
            {"notes": ""},
            {"tags": []},
            {"single": None},
            {"count": 0, "flag": False},
            {"notes": "changed", "labels": ["changed"]},
        )
        for values in empty_updates:
            denied = await client.patch(
                path,
                headers=case.member_headers,
                json={
                    "modelRevision": before["modelRevision"],
                    "expectedVersion": before["version"],
                    "values": values,
                },
            )
            assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
            assert await current() == before
        inverse_before = (
            await client.get(
                f"/api/records/{TARGET}/{first['id']}", headers=case.admin_headers
            )
        ).json()
        for field, operation, target_id in (
            ("tags", "unlink", first["id"]),
            ("single", "set", None),
        ):
            denied = await delta(field, operation, target_id)
            assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
            assert await current() == before
            assert (
                await client.get(
                    f"/api/records/{TARGET}/{first['id']}", headers=case.admin_headers
                )
            ).json() == inverse_before
        await grant(harness, case, Permission(KEY, "delete", "denied"))
        accepted = await client.patch(
            path,
            headers=case.member_headers,
            json={
                "modelRevision": before["modelRevision"],
                "expectedVersion": before["version"],
                "values": {"count": 0, "flag": False},
            },
        )
        assert accepted.status_code == HTTPStatus.OK, accepted.text
        assert accepted.json()["values"]["count"] == 0
        assert accepted.json()["values"]["flag"] is False
        for values, expected in SCALAR_CLEARS:
            state = await current()
            cleared = await client.patch(
                path,
                headers=case.member_headers,
                json={
                    "modelRevision": state["modelRevision"],
                    "expectedVersion": state["version"],
                    "values": values,
                },
            )
            assert cleared.status_code == HTTPStatus.OK, cleared.text
            for field, value in expected.items():
                assert cleared.json()["values"][field] == value

        assert (await delta("tags", "unlink", first["id"])).status_code == HTTPStatus.OK
        before = await current()
        inverse_before = (
            await client.get(
                f"/api/records/{TARGET}/{second['id']}", headers=case.admin_headers
            )
        ).json()
        unlinked = await delta("tags", "unlink", second["id"])
        assert unlinked.status_code == HTTPStatus.OK, unlinked.text
        unassigned = await delta("single", "set", None)
        assert unassigned.status_code == HTTPStatus.OK, unassigned.text
        after = await current()
        for field in ("tags", "single"):
            related = await client.post(
                f"/api/relations/{KEY}/{field}/query",
                headers=case.member_headers,
                json={
                    "anchor": {"objectKey": KEY, "recordId": record["id"]},
                    "direction": "forward",
                    "query": {},
                },
            )
            assert related.status_code == HTTPStatus.OK, related.text
            assert related.json()["items"] == []
        assert after["version"] == cast("int", before["version"]) + 2
        inverse_after = (
            await client.get(
                f"/api/records/{TARGET}/{second['id']}", headers=case.admin_headers
            )
        ).json()
        assert inverse_after["version"] == inverse_before["version"] + 1
        inverse_related = await client.post(
            f"/api/relations/{KEY}/tags/query",
            headers=case.member_headers,
            json={
                "anchor": {"objectKey": TARGET, "recordId": second["id"]},
                "direction": "reverse",
                "query": {},
            },
        )
        assert inverse_related.status_code == HTTPStatus.OK, inverse_related.text
        assert inverse_related.json()["items"] == []
        assert (await delta("single", "set", second["id"])).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


@pytest.mark.integration
@pytest.mark.parametrize("required", [False, True])
@pytest.mark.parametrize("own", [False, True])
def test_empty_owner_initializes_creator_without_assignment_permission(
    *, required: bool, own: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare(client, harness, required_owner=required)
        for assignment in (False, True):
            await grant(
                harness,
                case,
                *((Permission(KEY, "assign", "all"),) if assignment else ()),
                own=own,
            )
            for owner in ({}, {"owner": None}):
                record = await create_test_record(
                    client, case, KEY, member=True, **owner
                )
                payload = (
                    await client.get(
                        f"/api/records/{KEY}/{record['id']}",
                        headers=case.member_headers,
                    )
                ).json()
                assert payload["createdBy"] == str(case.member_id)
                labels = await client.post(
                    f"/api/relations/{KEY}/owner/query",
                    headers=case.member_headers,
                    json={
                        "anchor": {"objectKey": KEY, "recordId": record["id"]},
                        "direction": "forward",
                        "query": {},
                    },
                )
                assert labels.status_code == HTTPStatus.OK, labels.text
                assert [item["id"] for item in labels.json()["items"]] == [
                    str(case.member_id)
                ]
                if assignment and not required and not own:
                    cleared = await client.patch(
                        f"/api/records/{KEY}/{record['id']}",
                        headers=case.member_headers,
                        json={
                            "modelRevision": record["modelRevision"],
                            "expectedVersion": record["version"],
                            "values": {"owner": None},
                        },
                    )
                    assert cleared.status_code == HTTPStatus.OK, cleared.text
                    empty = await client.post(
                        f"/api/relations/{KEY}/owner/query",
                        headers=case.member_headers,
                        json={
                            "anchor": {"objectKey": KEY, "recordId": record["id"]},
                            "direction": "forward",
                            "query": {},
                        },
                    )
                    assert empty.status_code == HTTPStatus.OK, empty.text
                    assert empty.json()["items"] == []
                    assert cleared.json()["createdBy"] == str(case.member_id)
                if not assignment:
                    denied = await client.patch(
                        f"/api/records/{KEY}/{record['id']}",
                        headers=case.member_headers,
                        json={
                            "modelRevision": record["modelRevision"],
                            "expectedVersion": record["version"],
                            "values": {"owner": None},
                        },
                    )
                    assert denied.status_code == (
                        HTTPStatus.UNPROCESSABLE_ENTITY
                        if required
                        else HTTPStatus.FORBIDDEN
                    )
                    assert (
                        await client.get(
                            f"/api/records/{KEY}/{record['id']}",
                            headers=case.member_headers,
                        )
                    ).json() == payload

    run_http_scenario(scenario)


@pytest.mark.integration
@pytest.mark.parametrize("inverse", ["read_only", "read_only_after_create"])
def test_inverse_editability_is_independent_for_patch_and_delta(inverse: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare(client, harness, inverse=inverse)
        await grant(harness, case)
        target = await create_test_record(client, case, TARGET)
        record = await create_test_record(client, case, KEY, member=True)
        response = await client.post(
            f"/api/relations/{KEY}/tags/link",
            headers=case.member_headers,
            json={
                "anchor": {"objectKey": KEY, "recordId": record["id"]},
                "target": {"objectKey": TARGET, "recordId": target["id"]},
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "direction": "forward",
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        target_state = (
            await client.get(
                f"/api/records/{TARGET}/{target['id']}", headers=case.member_headers
            )
        ).json()
        denied = await client.post(
            f"/api/relations/{KEY}/tags/unlink",
            headers=case.member_headers,
            json={
                "anchor": {"objectKey": TARGET, "recordId": target["id"]},
                "target": {"objectKey": KEY, "recordId": record["id"]},
                "expectedVersion": target_state["version"],
                "modelRevision": record["modelRevision"],
                "direction": "reverse",
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        second = await create_test_record(client, case, KEY, member=True)
        patched = await client.patch(
            f"/api/records/{KEY}/{second['id']}",
            headers=case.member_headers,
            json={
                "modelRevision": second["modelRevision"],
                "expectedVersion": second["version"],
                "values": {"tags": [target["id"]]},
            },
        )
        assert patched.status_code == HTTPStatus.OK, patched.text
        fresh = (
            await client.get(
                f"/api/records/{TARGET}/{target['id']}", headers=case.member_headers
            )
        ).json()
        assert fresh["version"] == target_state["version"] + 1

    run_http_scenario(scenario)


@pytest.mark.integration
def test_inverse_edit_permission_cannot_be_bypassed_from_forward_endpoint() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare(client, harness)
        await grant(harness, case)
        target = await create_test_record(client, case, TARGET)
        record = await create_test_record(
            client, case, KEY, member=True, tags=[target["id"]]
        )
        await grant(harness, case, Permission(TARGET, "update", "denied", "tasks"))
        path = f"/api/records/{KEY}/{record['id']}"
        before = (await client.get(path, headers=case.member_headers)).json()
        inverse_path = f"/api/records/{TARGET}/{target['id']}"
        inverse_before = (
            await client.get(inverse_path, headers=case.member_headers)
        ).json()
        denied = await client.post(
            f"/api/relations/{KEY}/tags/unlink",
            headers=case.member_headers,
            json={
                "anchor": {"objectKey": KEY, "recordId": record["id"]},
                "target": {"objectKey": TARGET, "recordId": target["id"]},
                "expectedVersion": before["version"],
                "modelRevision": before["modelRevision"],
                "direction": "forward",
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        assert (await client.get(path, headers=case.member_headers)).json() == before
        assert (
            await client.get(inverse_path, headers=case.member_headers)
        ).json() == inverse_before

    run_http_scenario(scenario)
