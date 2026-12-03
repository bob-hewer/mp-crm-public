"""Author labels read lineage and bounded names without broad record values."""

from __future__ import annotations

from contextlib import contextmanager
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import UUID

import pytest
from sqlalchemy import event, update

from mp_crm.calculations.interpreter import Budget
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_relations_postgres import create_test_record, prepare_test_records

if TYPE_CHECKING:
    from collections.abc import Generator

    import httpx
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import RecordResult
    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SYSTEM_COLUMNS = {
    "id",
    "object_id",
    "version",
    "created_at",
    "updated_at",
    "deleted_at",
    "created_by_user_id",
    "updated_by_user_id",
}


@contextmanager
def observe_columns(
    harness: IdentityHarness,
) -> Generator[dict[str, list[set[str]]]]:
    reads: dict[str, list[set[str]]] = {"CalcScalar": [], "User": []}

    def capture(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        for key, selected_reads in reads.items():
            if statement.startswith("SELECT") and f'"record_{key}"' in statement:
                compiled = context.compiled
                assert compiled is not None
                selected = getattr(compiled.statement, "selected_columns", None)
                assert selected is not None
                selected_reads.append(set(selected.keys()))

    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        yield reads
    finally:
        event.remove(engine, "before_cursor_execute", capture)


async def scalar_record(
    harness: IdentityHarness, actor_id: UUID | None
) -> RecordResult:
    document = scalar_document({"enabled": True, "expression": "quantity * price"})
    fields = cast("dict[str, dict[str, object]]", document["fields"])
    fields["total"]["storage"] = "virtual"
    await apply_test_definitions(harness, [document])
    writer = await harness.container.get(RecordWriter)
    return await writer.create(
        "CalcScalar",
        {"name": "Projection", "quantity": 2, "price": "3.00"},
        actor_id=actor_id,
    )


async def admin_avatar(client: httpx.AsyncClient, case: Case) -> dict[str, object]:
    current = await client.get(f"/api/iam/users/{case.admin_id}")
    assert current.status_code == HTTPStatus.OK, current.text
    uploaded = await client.post(
        "/api/collaboration/User/attachments",
        headers=case.admin_headers,
        json={
            "recordId": str(case.admin_id),
            "fieldKey": "recordImage",
            "filename": "avatar.png",
            "content": "YQ==",
        },
    )
    assert uploaded.status_code == HTTPStatus.OK, uploaded.text
    attachment_id = uploaded.json()["id"]
    image: dict[str, object] = {
        "original": attachment_id,
        "crop": {"x": 0, "y": 0, "size": 1},
        "variants": {str(size): attachment_id for size in (64, 128, 256, 1024)},
    }
    updated = await client.patch(
        f"/api/iam/users/{case.admin_id}",
        headers=case.admin_headers,
        json={
            "expectedVersion": current.json()["version"],
            "values": {"recordImage": image},
        },
    )
    assert updated.status_code == HTTPStatus.OK, updated.text
    return image


@pytest.mark.parametrize("user_access", ["restricted", "all", "hidden_image"])
def test_authors_project_only_lineage_names_and_row_visible_allowed_images(
    user_access: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        image = await admin_avatar(client, case)
        row = await scalar_record(harness, case.admin_id)
        rules = [Permission("CalcScalar", "read", "all")]
        if user_access == "all":
            rules.append(Permission("$admin.users", "read", "all"))
        if user_access == "hidden_image":
            rules.append(Permission("User", "read", "all"))
            rules.append(Permission("User", "read", "denied", "recordImage"))
            rules.append(Permission("User", "read", "denied", "displayName"))
        await permission_rules(harness, case, *rules)
        await assign_test_role(harness, case)
        queries = await harness.container.get(AuthorizedRecordQueries)
        with (
            observe_columns(harness) as reads,
            patch.object(
                Budget, "spend", side_effect=AssertionError("Unexpected calculation")
            ),
        ):
            result = await queries.author_labels(case.member_id, "CalcScalar", row.id)
        label = {
            "id": str(case.admin_id),
            "label": "Owner",
            "readable": user_access != "restricted",
            "image": image if user_access == "all" else None,
        }
        assert result == {"createdBy": label, "updatedBy": label}
        assert reads["CalcScalar"] == [SYSTEM_COLUMNS]
        # The first User read is the actor's security account, owned by identity.
        assert "email" in reads["User"][0]
        bounded_reads = reads["User"][1:]
        expected: list[set[str]] = []
        if user_access == "all":
            expected.append(SYSTEM_COLUMNS)
        expected.append(
            SYSTEM_COLUMNS | {"displayName", "recordImage", "accountType"}
            if user_access == "all"
            else SYSTEM_COLUMNS | {"displayName", "accountType"}
        )
        assert bounded_reads == expected

    run_http_scenario(scenario)


def test_authors_keep_two_distinct_historical_names_and_uuid_fallback() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        invited = await client.post(
            "/api/iam/invitations",
            headers=case.admin_headers,
            json={"email": "unnamed@example.com"},
        )
        assert invited.status_code == HTTPStatus.CREATED, invited.text
        author_id = UUID(invited.json()["user"]["id"])
        # Current invitations receive an automatic title. Exercise a historical
        # unnamed author explicitly instead of relying on the old invitation default.
        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            table = record_table(await registry.get(connection, "User"))
            await connection.execute(
                update(table)
                .where(table.c.record_id == author_id)
                .values(displayName=""),
            )
        row = await scalar_record(harness, case.admin_id)
        # Seed historical authorship without impersonating an inactive invitee.
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == row.id)
                .values(updated_by_user_id=author_id)
            )
        await permission_rules(harness, case, Permission("CalcScalar", "read", "all"))
        await assign_test_role(harness, case)
        queries = await harness.container.get(AuthorizedRecordQueries)
        with observe_columns(harness) as reads:
            result = await queries.author_labels(case.member_id, "CalcScalar", row.id)
        assert result == {
            "createdBy": {
                "id": str(case.admin_id),
                "label": "Owner",
                "readable": False,
                "image": None,
            },
            "updatedBy": {
                "id": str(author_id),
                "label": str(author_id),
                "readable": False,
                "image": None,
            },
        }
        assert reads["CalcScalar"] == [SYSTEM_COLUMNS]
        assert reads["User"][1:] == [SYSTEM_COLUMNS | {"displayName", "accountType"}]

    run_http_scenario(scenario)


def test_authorless_record_does_not_read_bounded_users() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        row = await scalar_record(harness, None)
        queries = await harness.container.get(AuthorizedRecordQueries)
        with observe_columns(harness) as reads:
            result = await queries.author_labels(case.admin_id, "CalcScalar", row.id)
        assert result == {"createdBy": None, "updatedBy": None}
        assert reads["CalcScalar"] == [SYSTEM_COLUMNS]
        assert len(reads["User"]) == 1  # Actor account only.
        # A fresh HTTP boundary hits equal cached grants after the first read.
        for _ in range(2):
            response = await client.get(
                f"/api/records/CalcScalar/{row.id}/authors", headers=case.admin_headers
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json() == {"createdBy": None, "updatedBy": None}

    run_http_scenario(scenario)


def test_own_source_visibility_preserves_restricted_author_identity_and_errors() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        owned = await create_test_record(client, case, owner=str(case.member_id))
        other = await create_test_record(client, case)
        await permission_rules(harness, case, Permission("RelationTask", "read", "own"))
        await assign_test_role(harness, case)
        path = f"/api/records/RelationTask/{owned['id']}/authors"
        result = await client.get(path, headers=case.member_headers)
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["createdBy"] == {
            "id": str(case.admin_id),
            "label": "Owner",
            "readable": False,
            "image": None,
        }
        denied = await client.get(
            f"/api/records/RelationTask/{other['id']}/authors",
            headers=case.member_headers,
        )
        assert denied.status_code == HTTPStatus.NOT_FOUND, denied.text
        await permission_rules(harness, case)
        forbidden = await client.get(path, headers=case.member_headers)
        assert forbidden.status_code == HTTPStatus.FORBIDDEN, forbidden.text

    run_http_scenario(scenario)
