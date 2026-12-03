"""Bulk and import controls suppress automatic delivery while retaining audit."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.orm.execution.tables import audit, events, receipts
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_import_and_bulk_edits_can_skip_workflows() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        admin = await harness.container.get(WorkflowAdministration)
        for kind in ("create", "update", "delete"):
            flow = uuid4()
            await admin.save(
                case.admin_id,
                flow,
                0,
                kind,
                {
                    "name": kind,
                    "trigger": {"kind": kind, "object_key": BUSINESS},
                    "graph": {
                        "nodes": [{"id": "start", "label": "Start", "kind": "trigger"}],
                        "edges": [],
                    },
                },
            )
            await admin.publish(case.admin_id, flow, 1)
        root = f"/api/records/{BUSINESS}"
        for skip in (False, True):
            headers = dict(case.admin_headers)
            if skip:
                headers["X-MP-Ignore-Workflows"] = "true"
            result = await client.post(
                root + "/import",
                headers=headers,
                json={
                    "modelRevision": case.model_revision,
                    "headers": ["Name"],
                    "mapping": [{"column": 0, "field": "name"}],
                    "rows": [[str(skip)]],
                },
            )
            assert result.is_success, result.text
            page = await client.post(
                root + "/query", headers=case.admin_headers, json={}
            )
            (record,) = page.json()["items"]
            body = {
                "modelRevision": case.model_revision,
                "records": [{"id": record["id"], "expectedVersion": record["version"]}],
            }
            updated = await client.post(
                root + "/update-many",
                headers=headers,
                json={**body, "values": {"name": "Changed"}},
            )
            assert updated.is_success, updated.text
            page = await client.post(
                root + "/query", headers=case.admin_headers, json={}
            )
            (updated_row,) = page.json()["items"]
            deleted = await client.post(
                root + "/delete-many",
                headers=headers,
                json={
                    "modelRevision": case.model_revision,
                    "records": [
                        {"id": record["id"], "expectedVersion": updated_row["version"]}
                    ],
                },
            )
            assert deleted.is_success, deleted.text
            async with harness.database.engine.connect() as conn:
                history = (
                    await conn.execute(
                        select(
                            events.c.event_type,
                            events.c.suppression_reason,
                            receipts.c.subscription,
                        )
                        .join(audit, audit.c.id == events.c.audit_id)
                        .outerjoin(receipts, receipts.c.event_id == events.c.id)
                        .where(
                            events.c.record_id == UUID(record["id"]),
                            events.c.event_type.in_(
                                ("record.create", "record.update", "record.delete")
                            ),
                        )
                    )
                ).all()
            assert {row.event_type for row in history} == {
                "record.create",
                "record.update",
                "record.delete",
            }
            assert all(
                row.suppression_reason == ("explicit" if skip else None)
                for row in history
            )
            assert all((row.subscription is None) == skip for row in history)

    run_http_scenario(scenario, timeout=60)
