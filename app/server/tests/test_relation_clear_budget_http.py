"""A supported complete relation clear must fit the ordinary mutation journal."""

from __future__ import annotations

from contextlib import contextmanager
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import httpx
import pytest
from sqlalchemy import Table, event, or_, select, update
from sqlalchemy.engine import Engine

from mp_crm.bootstrap import create_app
from mp_crm.orm.execution.tables import audit, events
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from tests import test_relation_collection_scaling_postgres as scaling
from tests.test_auth_postgres import ORIGIN, login_client
from tests.test_identity_postgres import run_identity_scenario
from tests.test_relation_collection_scaling_postgres import (
    ANCHOR,
    FIELDS,
    TARGET,
    documents,
    seed,
)

if TYPE_CHECKING:
    from collections.abc import Generator
    from uuid import UUID

    from sqlalchemy.engine import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CLEAR_SIZE = 1000


@contextmanager
def mutation_statements() -> Generator[list[str]]:
    statements: list[str] = []

    def capture(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event
    ) -> None:
        statements.append(" ".join(statement.split()))

    event.listen(Engine, "before_cursor_execute", capture)
    try:
        yield statements
    finally:
        event.remove(Engine, "before_cursor_execute", capture)


async def seed_clear_fixture(
    harness: IdentityHarness, *, field_count: int, inverse: bool, overflow: bool
) -> scaling.Fixture:
    admin = await harness.bootstrap()
    sources = documents()
    if inverse:
        cast("dict[str, object]", sources[1]["fields"])["anchors"] = {
            "type": "relation_many"
        }
        relations = cast("dict[str, dict[str, object]]", sources[0]["relations"])
        relations[FIELDS[0]]["targetField"] = "anchors"
    if overflow:
        cast("dict[str, object]", sources[1]["fields"])["notes"] = {"type": "long_text"}
    with patch.object(scaling, "documents", return_value=sources):
        fixture = await seed(harness, 1, field_count, CLEAR_SIZE, owner=admin.id)
    if overflow:
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, TARGET)
            await connection.execute(
                update(record_table(definition)).values(notes="界" * 5000)
            )
    return fixture


@pytest.mark.parametrize(
    ("field_count", "inverse", "overflow"),
    [(1, False, False), (1, True, False), (2, False, False), (1, True, True)],
)
def test_thousand_relation_clear_is_one_atomic_audited_http_command(
    *,
    field_count: int,
    inverse: bool,
    overflow: bool,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        fixture = await seed_clear_fixture(
            harness, field_count=field_count, inverse=inverse, overflow=overflow
        )
        await harness.install_runtime()
        app = create_app(harness.settings)
        anchor = fixture.anchors[0]

        async def row_ids(table: Table) -> tuple[UUID, ...]:
            async with harness.database.engine.connect() as connection:
                return tuple(
                    (
                        await connection.execute(
                            select(table.c.id).where(
                                or_(
                                    (table.c.object_key == ANCHOR)
                                    & (table.c.record_id == anchor),
                                    (table.c.object_key == TARGET)
                                    & table.c.record_id.in_(fixture.targets),
                                ),
                            )
                        )
                    ).scalars()
                )

        async def journal_ids() -> tuple[tuple[UUID, ...], tuple[UUID, ...]]:
            return await row_ids(audit), await row_ids(events)

        async def target_versions() -> set[int]:
            async with harness.database.engine.connect() as connection:
                return set(
                    (
                        await connection.execute(
                            select(identity_table.c.version).where(
                                identity_table.c.id.in_(fixture.targets)
                            )
                        )
                    ).scalars()
                )

        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client)
            headers = {"X-CSRF-Token": csrf}
            metadata = await client.get(f"/api/metadata/objects/{ANCHOR}")
            assert metadata.status_code == HTTPStatus.OK, metadata.text
            proof = {
                "objectKey": ANCHOR,
                "recordId": str(anchor),
                "fieldKey": FIELDS[0],
                "expectedVersion": 1,
                "modelRevision": metadata.json()["modelRevision"],
                "policyRevision": metadata.json()["policyRevision"],
            }
            before = await journal_ids()
            with mutation_statements() as statements:
                response = await client.patch(
                    f"/api/records/{ANCHOR}/{anchor}",
                    headers=headers,
                    json={
                        "expectedVersion": 1,
                        "modelRevision": proof["modelRevision"],
                        "values": {
                            "name": "Cleared together",
                            **{
                                field: {
                                    "add": [],
                                    "remove": [str(item) for item in fixture.targets],
                                }
                                for field in FIELDS[:field_count]
                            },
                        },
                    },
                )
            edge_deletes = [
                sql
                for sql in statements
                if sql.startswith("DELETE FROM rel_scaling_anchor_")
            ]
            identity_updates = [
                sql for sql in statements if sql.startswith("UPDATE record_identity ")
            ]
            target_reads = [
                sql
                for sql in statements
                if sql.startswith("SELECT") and '"record_ScalingTarget"' in sql
            ]
            assert len(edge_deletes) == field_count * (CLEAR_SIZE // 100)
            assert len(identity_updates) <= 1 + (CLEAR_SIZE // 100 if inverse else 0)
            assert len(target_reads) <= 5 * field_count * (CLEAR_SIZE // 100) + 5
            if response.status_code != HTTPStatus.OK:
                for field in FIELDS[:field_count]:
                    unchanged = await client.post(
                        "/api/field-values/snapshot",
                        headers=headers,
                        json={**proof, "fieldKey": field},
                    )
                    assert unchanged.status_code == HTTPStatus.OK, unchanged.text
                    assert unchanged.json()["value"] == [
                        str(item) for item in fixture.targets
                    ]
                    assert unchanged.json()["atVersion"] == 1
                assert await journal_ids() == before
                assert await target_versions() == {1}
            if overflow:
                assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
                assert response.json()["error"]["code"] == "VALIDATION_FAILED"
                assert (
                    "transactional audit budget" in response.json()["error"]["message"]
                )
                return
            assert response.status_code == HTTPStatus.OK, response.text
            for field in FIELDS[:field_count]:
                after = await client.post(
                    "/api/field-values/snapshot",
                    headers=headers,
                    json={
                        **proof,
                        "fieldKey": field,
                        "expectedVersion": response.json()["version"],
                    },
                )
                assert after.status_code == HTTPStatus.OK, after.text
                assert after.json()["value"] == []
            assert response.json()["values"]["name"] == "Cleared together"
            assert await target_versions() == ({2} if inverse else {1})
            persisted = await journal_ids()
            expected = CLEAR_SIZE * field_count + 1 + (CLEAR_SIZE if inverse else 0)
            assert len(set(persisted[0]) - set(before[0])) == expected
            assert len(set(persisted[1]) - set(before[1])) == expected

    run_identity_scenario(scenario, timeout=120)
