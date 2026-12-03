"""PG projection matrix: fresh auth, metadata builds and encoded frame bytes."""

from __future__ import annotations

import json
import logging
from time import perf_counter
from typing import TYPE_CHECKING, Literal
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event
from sqlalchemy.orm import Session

from mp_crm.api.field_editing_live import FieldEditingLive
from mp_crm.api.live_routes import project_update
from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.access.models import Permission
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from tests.test_access_postgres import (
    assign_test_role,
    current_policy_revision,
    permission_rules,
)
from tests.test_auth_postgres import COOKIE, run_http_scenario
from tests.test_relations_postgres import SOURCE, prepare_test_records
from tests.value_assertions import object_items

if TYPE_CHECKING:
    import httpx
    from sqlalchemy.engine import Connection
    from sqlalchemy.orm import SessionTransaction

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("scope", ["own", "group"])
@pytest.mark.parametrize("consumers", [1, 10, 50])
@pytest.mark.parametrize("watched", [1, 50])
def test_restricted_projection_matrix(
    scope: Literal["own", "group"], consumers: int, watched: int
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await permission_rules(harness, case, Permission(SOURCE, "read", scope))
        await assign_test_role(harness, case)
        if scope == "group":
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
        writer = await harness.container.get(RecordWriter)
        rows = [
            await writer.create(SOURCE, {"name": f"Visible {index}"})
            for index in range(watched)
        ]
        forbidden = await writer.create(SOURCE, {"name": "Do not disclose"})
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            graph = RelationGraph(await registry.all(connection))
            relation = graph.get(SOURCE, "owner" if scope == "own" else "group")
            await connection.execute(
                relation_table(relation).insert(),
                [
                    {
                        "source_id": row.id,
                        "target_id": case.member_id
                        if scope == "own"
                        else case.group_id,
                    }
                    for row in rows
                ],
            )
        sessions = await harness.container.get(SessionAccess)
        records = await harness.container.get(AuthorizedLiveRecords)
        editing = await harness.container.get(FieldEditing)
        token = case.member_headers["Cookie"].removeprefix(f"{COOKIE}=")
        connections = [
            FieldEditingLive(editing, sessions, token) for _ in range(consumers)
        ]
        for fields in connections:
            reply = await fields.receive(
                json.dumps(
                    {
                        "type": "field.watch",
                        "requestId": str(uuid4()),
                        "addresses": [
                            {
                                "objectKey": SOURCE,
                                "recordId": str(row.id),
                                "fieldKey": "name",
                            }
                            for row in rows
                        ],
                    }
                )
            )
            assert "error" not in reply
            assert len(object_items(reply["fields"])) == watched
        update: dict[str, object] = {
            "type": "records.changed",
            "sequence": 1,
            "records": {SOURCE: [str(row.id) for row in [*rows, forbidden]]},
            "relations": {},
        }
        session_repository = await harness.container.get(ISessionRepository)
        transactions = 0

        def began(
            _session: Session, _transaction: SessionTransaction, _connection: Connection
        ) -> None:
            nonlocal transactions
            transactions += 1

        started = perf_counter()
        event.listen(Session, "after_begin", began)
        try:
            with (
                patch.object(
                    session_repository,
                    "get_authentication_state_by_token",
                    wraps=session_repository.get_authentication_state_by_token,
                ) as auth,
                patch(
                    "mp_crm.records.registry.CalculationCatalogue",
                    wraps=CalculationCatalogue,
                ) as metadata,
            ):
                frames = [
                    await project_update(sessions, token, fields, records, update)
                    for fields in connections
                ]
                assert auth.call_count == transactions == consumers
                # Registry L1 may reuse the compiled domain across transactions;
                # each consumer still authenticates under its own fresh UoW.
                assert metadata.call_count <= consumers
        finally:
            event.remove(Session, "after_begin", began)
        for frame in frames:
            assert frame["records"] == {SOURCE: None}
            assert len(object_items(frame["fields"])) == watched
            encoded = json.dumps(frame)
            assert str(forbidden.id) not in encoded
            assert "Do not disclose" not in encoded
        logging.getLogger(__name__).info(
            json.dumps(
                {
                    "scope": scope,
                    "consumers": consumers,
                    "watched": watched,
                    "outerUows": transactions,
                    "auth": auth.call_count,
                    "metadataBuilds": metadata.call_count,
                    "bytes": sum(len(json.dumps(frame).encode()) for frame in frames),
                    "seconds": round(perf_counter() - started, 3),
                }
            )
        )

    run_http_scenario(scenario, timeout=240)
