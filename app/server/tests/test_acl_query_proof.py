"""Current-stack PostgreSQL proof against an independent row visibility oracle."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest
from sqlalchemy import Select, select
from sqlalchemy.dialects import postgresql

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.records.storage import identity_table
from tests.execution_support import history
from tests.presentation_support import ENTITY, create, setup
from tests.test_access_postgres import (
    assign_test_role,
    current_policy_revision,
    permission_rules,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from mp_crm.core.access.models import PermissionScope
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("scope", ["own", "group", "all"])
def test_sql_http_and_audit_match_precommitted_scope_oracle(  # noqa: PLR0915
    scope: PermissionScope,
) -> None:
    async def scenario(  # noqa: PLR0915
        client: httpx.AsyncClient, harness: IdentityHarness
    ) -> None:
        case = await setup(client, harness)
        # Fixture oracle is declared from ownership and membership, independently
        # of the policy compiler's result or any returned row order.
        owned = await create(
            harness,
            case.admin_id,
            "Owned",
            owner=str(case.member_id),
            secret="private-owned",  # noqa: S106 - test field, not a credential
        )
        shared = await create(
            harness,
            case.admin_id,
            "Shared",
            owner=str(case.admin_id),
            group=str(case.group_id),
            secret="private-shared",  # noqa: S106 - test field, not a credential
        )
        foreign = await create(
            harness,
            case.admin_id,
            "Foreign",
            owner=str(case.admin_id),
            secret="private-foreign",  # noqa: S106 - test field, not a credential
        )
        fixtures = (owned, shared, foreign)
        expected: dict[str, set[UUID]] = {
            "own": {owned.id},
            "group": {owned.id, shared.id},
            "all": {item.id for item in fixtures},
        }
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_member",
                case.group_id,
                case.member_id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
        await permission_rules(
            harness,
            case,
            Permission(ENTITY, "read", scope),
            Permission(ENTITY, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)

        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)

        async def sql_selection() -> tuple[Select[tuple[UUID]], str]:
            decision = await authorization.resolve(case.member_id, ENTITY)
            statement = select(identity_table.c.id).where(
                identity_table.c.object_id == decision.definition.id,
                selection_predicate(decision.definition, decision.selection("read")),
            )
            sql = str(statement.compile(dialect=postgresql.dialect()))
            return statement, sql

        statement, sql = await uow.execute(sql_selection, read=True)
        async with harness.database.engine.connect() as connection:
            sql_ids = set((await connection.execute(statement)).scalars())
        assert sql_ids == expected[scope]
        assert ("EXISTS" in sql) is (scope != "all")
        if scope != "all":
            assert "target_id" in sql
            assert "source_id" in sql

        path = f"/api/records/{ENTITY}"
        response = await client.post(
            path + "/query",
            headers=case.member_headers,
            json={"sortField": "name", "sortDirection": "asc"},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        page = response.json()
        assert page["total"] == len(expected[scope])
        assert {UUID(row["id"]) for row in page["items"]} == expected[scope]
        assert [row["values"]["name"] for row in page["items"]] == sorted(
            row["values"]["name"] for row in page["items"]
        )
        assert all("secret" not in row["values"] for row in page["items"])
        counted = await client.post(
            path + "/count", headers=case.member_headers, json={}
        )
        assert counted.status_code == HTTPStatus.OK, counted.text
        assert counted.json()["count"] == len(expected[scope])
        foreign_filter = [{"field": "name", "op": "eq", "value": "Foreign"}]
        filtered_foreign = await client.post(
            path + "/query",
            headers=case.member_headers,
            json={"filters": foreign_filter},
        )
        assert filtered_foreign.status_code == HTTPStatus.OK, filtered_foreign.text
        assert filtered_foreign.json()["total"] == int(foreign.id in expected[scope])
        foreign_count = await client.post(
            path + "/count",
            headers=case.member_headers,
            json={"filters": foreign_filter},
        )
        assert foreign_count.status_code == HTTPStatus.OK, foreign_count.text
        assert foreign_count.json()["count"] == int(foreign.id in expected[scope])

        for item in fixtures:
            audit_before = await history(harness, item.id)
            found = await client.get(f"{path}/{item.id}", headers=case.member_headers)
            audit_after = await history(harness, item.id)
            if item.id in expected[scope]:
                assert found.status_code == HTTPStatus.OK, found.text
                assert "secret" not in found.json()["values"]
                assert len(audit_after) == len(audit_before) + 1
                assert audit_after[-1]["type"] == "record.read"
                context = cast("dict[str, object]", audit_after[-1]["context"])
                assert context["actorUserId"] == str(case.member_id)
            else:
                assert found.status_code == HTTPStatus.NOT_FOUND, found.text
                assert audit_after == audit_before

        failures: list[tuple[str, str]] = []
        for field in ("secret", "unknown"):
            probes = (
                (
                    "query",
                    {"filters": [{"field": field, "op": "eq", "value": "probe"}]},
                ),
                (
                    "count",
                    {"filters": [{"field": field, "op": "eq", "value": "probe"}]},
                ),
                ("query", {"sortField": field}),
            )
            for endpoint, payload in probes:
                denied = await client.post(
                    path + "/" + endpoint,
                    headers=case.member_headers,
                    json=payload,
                )
                assert denied.status_code == HTTPStatus.FORBIDDEN, (field, denied.text)
                error = cast("dict[str, str]", denied.json()["error"])
                failures.append((error["code"], error["message"]))
                assert "private-" not in denied.text
        assert len(set(failures)) == 1

        searched = await client.post(
            path + "/query",
            headers=case.member_headers,
            json={"search": "private-foreign"},
        )
        assert searched.status_code == HTTPStatus.OK, searched.text
        assert searched.json()["total"] == 0

    run_http_scenario(scenario)


def test_view_queries_reject_hidden_and_unknown_fields_identically() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(ENTITY, "read", "all"),
            Permission(ENTITY, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        calendar_range: dict[str, object] = {
            "start": "2026-09-15T00:00:00Z",
            "endExclusive": "2026-09-16T00:00:00Z",
        }
        for route, payload in (
            ("table/query", {}),
            ("kanban/columns", {}),
            ("kanban/cards", {"optionKey": "todo"}),
            ("calendar/query", calendar_range),
        ):
            errors: list[tuple[str, str]] = []
            for field in ("secret", "unknown"):
                response = await client.post(
                    f"/api/views/{ENTITY}/{route}",
                    headers=case.member_headers,
                    json=payload
                    | {"filters": [{"field": field, "op": "eq", "value": "probe"}]},
                )
                assert response.status_code == HTTPStatus.FORBIDDEN, response.text
                error = cast("dict[str, str]", response.json()["error"])
                errors.append((error["code"], error["message"]))
            assert errors[0] == errors[1]

    run_http_scenario(scenario)
