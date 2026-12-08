"""The complete field snapshot and typed deltas share ordinary API boundaries."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import httpx
import pytest

from mp_crm.bootstrap import create_app
from mp_crm.calculations.rebuild_actions import CalculationRebuildActions
from mp_crm.core.access.models import Permission
from mp_crm.records.writer import RecordWriter
from tests.replay_support import replay_key
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import ORIGIN, login_client, run_http_scenario
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_order_payments_postgres import OrderApi, add_line, allocate, install
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SNAPSHOT_SIZE = 51


def test_complete_snapshot_and_delta_are_typed_and_session_fenced() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, SNAPSHOT_SIZE, owner=admin.id)
        await harness.install_runtime()
        app = create_app(harness.settings)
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
            model = metadata.json()["modelRevision"]
            body = {
                "objectKey": ANCHOR,
                "recordId": str(fixture.anchors[0]),
                "fieldKey": FIELDS[0],
                "expectedVersion": 1,
                "modelRevision": model,
                "policyRevision": metadata.json()["policyRevision"],
            }
            path = "/api/field-values/snapshot"
            denied = await client.post(path, json=body)
            assert denied.status_code == HTTPStatus.FORBIDDEN
            response = await client.post(path, headers=headers, json=body)
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["value"] == [str(item) for item in fixture.targets]
            assert response.json()["atVersion"] == 1
            assert "record" not in response.json()
            invalid = await client.patch(
                f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                headers=headers,
                json={
                    "modelRevision": model,
                    "expectedVersion": 1,
                    "values": {
                        "unknownField": "Must not bypass validation",
                        "name": "Must not commit",
                        FIELDS[0]: {"add": [], "remove": [str(fixture.targets[0])]},
                    },
                },
            )
            assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
            assert invalid.json()["error"]["code"] == "VALIDATION_FAILED"
            for value in (
                [str(item) for item in fixture.targets] + [str(fixture.targets[0])],
                {"add": [str(fixture.targets[0])] * 2, "remove": []},
            ):
                normalized = await client.patch(
                    f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                    headers=headers,
                    json={
                        "modelRevision": model,
                        "expectedVersion": 1,
                        "values": {FIELDS[0]: value},
                    },
                )
                assert normalized.status_code == HTTPStatus.OK, normalized.text
                assert normalized.json()["version"] == 1
                assert normalized.json()["values"]["name"] == f"{ANCHOR} 0000"
            # Full selection is not constrained by candidate page size.
            candidates = await client.post(
                f"/api/relations/{ANCHOR}/{FIELDS[0]}/candidates",
                headers=headers,
                json={
                    "anchor": {
                        "objectKey": ANCHOR,
                        "recordId": str(fixture.anchors[0]),
                    },
                    "relatedObject": TARGET,
                    "selected": [
                        {"objectKey": TARGET, "recordId": str(item)}
                        for item in fixture.targets
                    ],
                    "query": {"limit": 1, "offset": 0},
                },
            )
            assert candidates.status_code == HTTPStatus.OK, candidates.text
            assert candidates.json()["total"] == 0
            document = await client.get("/api/openapi.json")
            assert document.status_code == HTTPStatus.OK, document.text
            schemas = document.json()["components"]["schemas"]
            field = schemas[f"MpEntity_{ANCHOR}_Patch"]["properties"]["values"][
                "properties"
            ][FIELDS[0]]
            assert field["oneOf"][0]["type"] == "array"
            assert "maxItems" not in field["oneOf"][0]
            assert "uniqueItems" not in field["oneOf"][0]
            assert "uniqueItems" not in field["oneOf"][1]["properties"]["add"]
            assert field["oneOf"][1]["required"] == ["add", "remove"]
            assert path in document.json()["paths"]
            changed = await client.patch(
                f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                headers=headers,
                json={
                    "modelRevision": model,
                    "expectedVersion": 1,
                    "values": {
                        "name": "Changed with its collection",
                        FIELDS[0]: {"add": [], "remove": [str(fixture.targets[0])] * 2},
                    },
                },
            )
            assert changed.status_code == HTTPStatus.OK, changed.text
            assert changed.json()["values"]["name"] == "Changed with its collection"
            stale = await client.post(path, headers=headers, json=body)
            assert stale.status_code == HTTPStatus.CONFLICT, stale.text
            assert stale.json()["error"]["code"] == "CONFLICT"
            current = await client.post(
                path,
                headers=headers,
                json={**body, "expectedVersion": changed.json()["version"]},
            )
            assert current.status_code == HTTPStatus.OK, current.text
            assert set(cast("list[str]", current.json()["value"])) == {
                str(item) for item in fixture.targets[1:]
            }

    run_identity_scenario(scenario, timeout=60)


def test_relation_mutations_validate_the_field_owner_in_both_directions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Order")
        service = await api.create("Service", name="Support", price="1.00")
        high = await add_line(api, order, service, 5, 100)
        low = await add_line(api, order, service, 1, 100)
        payment = await api.create("Payment", order=order.id, status="draft")
        item = await allocate(api, payment, high, 400)
        for endpoint, direction, anchor, target in (
            ("set", "forward", item, low.record),
            ("unlink", "reverse", high.record, item),
        ):
            current = await api.read(anchor)
            result = await client.post(
                f"/api/relations/PaymentItem/serviceItem/{endpoint}",
                json={
                    "anchor": {"objectKey": current.object_key, "recordId": current.id},
                    "target": {"objectKey": target.object_key, "recordId": target.id},
                    "direction": direction,
                    "modelRevision": current.model_revision,
                    "expectedVersion": current.version,
                },
            )
            assert result.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, result.text
            assert result.json()["error"]["details"]["validationMessage"]["field"] == (
                "serviceItem" if direction == "forward" else "paymentItems"
            )
            assert (await api.read(current)).version == current.version
            await api.check(item, amount=400)
        # Scalars and relations in one PATCH must validate against their final state.
        await api.update(item, serviceItem=low.record.id, amount="1.00")
        await api.check(item, amount=100)

    run_http_scenario(scenario, timeout=90)


def test_validation_on_polymorphic_sources_does_not_treat_a_hidden_row_as_empty() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        targets = ("CalcProject", "CalcItem")
        conditions = [
            {
                "field": "name",
                "op": "eq",
                "value": {"$field": "target.name", "$object": key},
            }
            for key in targets
        ]
        probe: dict[str, object] = {
            "formatVersion": 2,
            "key": "ValidationProbe",
            "titleField": "name",
            "fields": {
                "name": {
                    "type": "short_text",
                    "rules": {
                        "validation": {
                            "invalidWhen": [{"logic": "or", "filters": conditions}],
                            "message": "Use a distinct record name",
                        }
                    },
                },
                "target": {
                    "type": "relation",
                    "rules": {
                        "validation": {
                            "invalidWhen": [{"field": "target", "op": "is_null"}],
                            "message": "Select the linked record",
                        }
                    },
                },
            },
            "relations": {
                "target": {
                    "kind": "polymorphic_to_one",
                    "sourceField": "target",
                    "allowedTargets": list(targets),
                }
            },
        }
        await apply_test_definitions(harness, [*relation_documents(owner=True), probe])
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "Public project"})
        hidden = await writer.create("CalcItem", {"name": "Private amount detail"})
        await permission_rules(
            harness,
            case,
            Permission("ValidationProbe", "read", "all"),
            Permission("ValidationProbe", "update", "all"),
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "own"),
        )
        await assign_test_role(harness, case)
        meta = await client.get(
            "/api/metadata/objects/ValidationProbe", headers=case.admin_headers
        )
        model = meta.json()["modelRevision"]
        missing = await client.post(
            "/api/records/ValidationProbe",
            headers=case.admin_headers,
            json={"modelRevision": model, "values": {"name": "Linked record"}},
        )
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, missing.text
        reason = missing.json()["error"]["details"]["validationMessage"]
        assert (reason["field"], reason["values"]) == (
            "target",
            ["Select the linked record"],
        )
        for target in (project, hidden):
            create = await client.post(
                "/api/records/ValidationProbe",
                headers=case.admin_headers,
                json={
                    "values": {
                        "name": "Linked record",
                        "target": {
                            "objectKey": target.object_key,
                            "recordId": str(target.id),
                        },
                    },
                    "modelRevision": model,
                },
            )
            assert create.status_code == HTTPStatus.CREATED, create.text
            row = create.json()
            patch = {
                "expectedVersion": row["version"],
                "modelRevision": model,
                "values": {"name": "Allowed"},
            }
            path = "/api/records/ValidationProbe/" + row["id"]
            duplicate = await client.patch(
                path,
                headers=case.admin_headers,
                json={**patch, "values": {"name": target.values["name"]}},
            )
            assert duplicate.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
                duplicate.text
            )
            assert (
                duplicate.json()["error"]["details"]["validationMessage"]["field"]
                == "name"
            )
            edit = await client.patch(path, headers=case.member_headers, json=patch)
            if target == project:
                assert edit.status_code == HTTPStatus.OK, edit.text
            else:
                assert edit.status_code == HTTPStatus.FORBIDDEN, edit.text
                assert "Private amount detail" not in edit.text
                assert "Use a distinct record name" not in edit.text
                latest = await client.get(path, headers=case.admin_headers)
                assert latest.json()["version"] == row["version"]

    run_http_scenario(scenario, timeout=90)


async def _conditional_relation_schema(
    client: httpx.AsyncClient, harness: IdentityHarness
) -> OrderApi:
    documents = relation_documents()
    project, item = (
        cast("dict[str, dict[str, object]]", doc["fields"]) for doc in documents
    )
    gated = [{"field": "name", "op": "eq", "value": "Active"}]
    project["items"]["rules"] = {"required": gated, "visible": gated}
    item["project"].update(
        required=True,
        editability="read_only",
        rules={
            "required": [{"field": "name", "op": "eq", "value": "Free"}],
            "editable": gated,
            "visible": gated,
        },
    )
    await apply_test_definitions(harness, documents)
    revisions: dict[str, str] = {}
    for key in ("CalcProject", "CalcItem"):
        response = await client.get(f"/api/metadata/objects/{key}")
        assert response.status_code == HTTPStatus.OK, response.text
        metadata = response.json()
        revisions[key] = metadata["modelRevision"]
        if key == "CalcItem":
            field = next(
                field for field in metadata["fields"] if field["key"] == "project"
            )
            assert field["rules"] == item["project"]["rules"]
            assert field["uiEditable"] is True
            schema = metadata["valuesSchemas"]["create"]
            assert "project" not in schema["required"]
            assert {"type": "null"} in schema["properties"]["project"]["anyOf"]
    return OrderApi(client, revisions)


def test_conditional_relation_rules_apply_to_records_and_both_endpoints() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        client.headers["X-CSRF-Token"] = csrf
        api = await _conditional_relation_schema(client, harness)
        first = await api.create("CalcProject", name="Open")
        second = await api.create("CalcProject", name="Other")
        child = await api.create("CalcItem", name="Free")
        missing = await api.patch(child, name="Active")
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, missing.text
        assert (
            missing.json()["error"]["details"]["validationMessages"][0]["field"]
            == "project"
        )
        blocked = await api.patch(child, project=first.id)
        assert blocked.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, blocked.text
        await api.update(child, name="Active", project=first.id)
        await api.update(child, name="Locked")
        # A submitted unchanged value is not a link edit.
        await api.update(child, project=first.id)
        project_before = await api.read(first)
        inverse = await api.patch(first, items={"add": [], "remove": [child.id]})
        assert inverse.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, inverse.text
        reasons = inverse.json()["error"]["details"]["validationMessages"]
        assert {reason["key"] for reason in reasons} == {
            "apiValidationRequiredInverseRelation",
            "apiValidationReadOnlyInverseRelation",
        }
        assert all(reason["field"] == "items" for reason in reasons)
        assert (await api.read(first)).version == project_before.version
        await api.update(child, name="Active", project=second.id)
        await api.update(second, name="Active")
        blocked = await api.patch(child, project=first.id)
        assert blocked.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, blocked.text
        assert (
            blocked.json()["error"]["details"]["validationMessage"]["field"]
            == "project"
        )
        await api.update(second, name="Other")
        await api.update(child, project=first.id)
        standalone = await client.post(
            "/api/relations/CalcItem/project/unlink",
            json={
                "anchor": {"objectKey": "CalcItem", "recordId": child.id},
                "target": {"objectKey": "CalcProject", "recordId": first.id},
                "direction": "forward",
                "modelRevision": api.revisions["CalcItem"],
                "expectedVersion": (await api.read(child)).version,
            },
        )
        assert standalone.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
            standalone.text
        )
        assert (
            standalone.json()["error"]["details"]["validationMessages"][0]["field"]
            == "project"
        )

    run_http_scenario(scenario, timeout=90)


def test_revalidating_a_collection_requires_access_to_every_candidate() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        probe: dict[str, object] = {
            "formatVersion": 2,
            "key": "BatchCheck",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "lines": {
                    "type": "relation_many",
                    "rules": {
                        "validation": {
                            "relatedObject": "CalcItem",
                            "onEnter": [
                                {
                                    "field": "name",
                                    "op": "eq",
                                    "value": "!Post",
                                    "left": {
                                        "$expr": '"!" . currentRecord.values.name'
                                    },
                                }
                            ],
                            "invalidWhen": [
                                {"field": "amount", "op": "gt", "value": "1.00"}
                            ],
                            "message": "Some allocation exceeds the permitted amount",
                        }
                    },
                },
            },
            "relations": {
                "lines": {
                    "sourceField": "lines",
                    "kind": "many_to_many",
                    "target": "CalcItem",
                }
            },
        }
        await apply_test_definitions(harness, [*relation_documents(owner=True), probe])
        writer = await harness.container.get(RecordWriter)
        denied = await writer.create(
            "CalcItem", {"name": "Private allocation", "amount": "2.00"}
        )
        await permission_rules(
            harness,
            case,
            Permission("BatchCheck", "read", "all"),
            Permission("BatchCheck", "update", "all"),
            Permission("CalcItem", "read", "own"),
        )
        await assign_test_role(harness, case)
        meta = await client.get(
            "/api/metadata/objects/BatchCheck", headers=case.admin_headers
        )
        model = meta.json()["modelRevision"]
        create = await client.post(
            "/api/records/BatchCheck",
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "values": {"name": "Draft", "lines": [str(denied.id)]},
            },
        )
        assert create.status_code == HTTPStatus.CREATED, create.text
        row = create.json()
        path = "/api/records/BatchCheck/" + row["id"]
        payload = {
            "modelRevision": model,
            "expectedVersion": row["version"],
            "values": {"name": "Post"},
        }
        hidden = await client.patch(path, headers=case.member_headers, json=payload)
        assert hidden.status_code == HTTPStatus.FORBIDDEN, hidden.text
        assert "Private allocation" not in hidden.text
        assert "Some allocation" not in hidden.text
        visible = await client.patch(path, headers=case.admin_headers, json=payload)
        assert visible.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, visible.text
        assert (
            visible.json()["error"]["details"]["validationMessage"]["field"] == "lines"
        )
        current = await client.get(path, headers=case.admin_headers)
        assert current.json()["version"] == row["version"]
        empty = await client.patch(
            path,
            headers=case.admin_headers,
            json={**payload, "values": {"name": "Post", "lines": []}},
        )
        assert empty.status_code == HTTPStatus.OK, empty.text

    run_http_scenario(scenario, timeout=90)


def test_linked_rules_lock_plain_rows_and_can_read_a_system_reference() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, actor = await login_client(client)
        client.headers["X-CSRF-Token"] = csrf

        def validation(key: str, left: str) -> dict[str, object]:
            condition: dict[str, object] = {
                "field": left,
                "op": "eq",
                "value": {"$field": "name", "$scope": "owner"},
            }
            if key == "PlainLine":
                source = (
                    "concat(currentRecord.values.suffix, currentRecord.values.name)"
                )
                condition["left"] = {"$expr": {"source": source, "version": 2}}
            return {
                "relatedObject": key,
                "invalidWhen": [condition],
                "message": "The selected record cannot have the same name",
            }

        documents: list[dict[str, object]] = [
            {
                "formatVersion": 2,
                "key": "PlainLine",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text"},
                    "suffix": {"type": "short_text"},
                },
            },
            {
                "formatVersion": 2,
                "key": "PlainDocument",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text"},
                    "memo": {"type": "short_text"},
                    "lines": {
                        "type": "relation_many",
                        "rules": {"validation": validation("PlainLine", "name")},
                    },
                    "person": {
                        "type": "relation",
                        "rules": {"validation": validation("User", "displayName")},
                    },
                },
                "relations": {
                    "lines": {
                        "kind": "many_to_many",
                        "sourceField": "lines",
                        "target": "PlainLine",
                    },
                    "person": {
                        "kind": "many_to_one",
                        "sourceField": "person",
                        "target": "User",
                    },
                },
            },
        ]
        await apply_test_definitions(harness, documents)
        revisions = {
            key: (await client.get(f"/api/metadata/objects/{key}")).json()[
                "modelRevision"
            ]
            for key in ("PlainLine", "PlainDocument")
        }
        api = OrderApi(client, revisions)
        line = await api.create("PlainLine", name="Line", suffix="Matched:")
        record = await api.create(
            "PlainDocument", name="Doc", lines=[line.id], person=actor.id
        )
        await api.update(record, memo="Unrelated scalar")
        for value, field in (
            ("Matched:Line", "lines"),
            (actor.values["displayName"], "person"),
        ):
            failed = await api.patch(record, name=value)
            assert failed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, failed.text
            assert (
                failed.json()["error"]["details"]["validationMessage"]["field"] == field
            )
        assert (await api.read(record)).values["name"] == "Doc"

    run_http_scenario(scenario, timeout=90)


def test_pending_balance_rejects_allocation_and_payment_without_changing_either() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Order")
        service = await api.create("Service", name="Service", price="5.00")
        line = await add_line(api, order, service, 1, 500)
        parent = await api.create("Payment", order=order.id, status="draft")
        item = await allocate(api, parent, line, 100)
        actions = await harness.container.get(CalculationRebuildActions)
        csrf, actor = await login_client(client)
        client.headers["X-CSRF-Token"] = csrf
        await actions.enqueue_calculation(
            UUID(actor.id),
            "ServiceItem",
            "dueAmount",
            run_automations=False,
            idempotency_key="pending-balance",
        )
        for record, patch, control in (
            (item, {"amount": "2.00"}, "serviceItem"),
            (parent, {"status": "completed"}, "paymentItems"),
        ):
            before = await api.read(record)
            blocked = await api.patch(record, **patch)
            assert blocked.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, blocked.text
            reason = blocked.json()["error"]["details"]["validationMessage"]
            assert (reason["key"], reason["field"]) == (
                "apiValidationLinkedPending",
                control,
            )
            assert (await api.read(record)).version == before.version

    run_http_scenario(scenario, timeout=90)


def test_parent_and_related_drafts_commit_together_and_replay_one_result() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Order")
        service = await api.create("Service", name="Service", price="3.35")
        lines = [await add_line(api, order, service, 2, 335) for _ in range(2)]
        parent = str(uuid4())
        ids = [str(uuid4()), str(uuid4())]
        drafts = [
            {
                "fieldKey": "paymentItems",
                "objectKey": "PaymentItem",
                "recordId": key,
                "modelRevision": api.revisions["PaymentItem"],
                "values": {"amount": "2.50", "serviceItem": line.record.id},
            }
            for key, line in zip(ids, lines, strict=True)
        ]

        def payload(status: str, values: dict[str, str]) -> dict[str, object]:
            return {
                "recordId": parent,
                "modelRevision": api.revisions["Payment"],
                "values": {"order": order.id, "status": status, "paymentItems": ids},
                "relatedDrafts": [drafts[0], {**drafts[1], "values": values}],
            }

        values = {
            "serviceItem": lines[1].record.id,
            "amount": "2.50",
            "payment": parent,
        }
        path = "/api/records/Payment"
        bad = await client.post(
            path, json=payload("draft", values | {"amount": "6.71"})
        )
        assert bad.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, bad.text
        details = bad.json()["error"]["details"]
        assert details["relatedDraft"] == {
            "fieldKey": "paymentItems",
            "objectKey": "PaymentItem",
            "recordId": ids[1],
        }
        assert details["validationMessages"][0]["field"] == "serviceItem"
        conflict = await client.post(path, json=payload("completed", values))
        assert conflict.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, conflict.text
        assert (
            conflict.json()["error"]["details"]["validationMessage"]["key"]
            == "apiValidationDraftGate"
        )
        tampered = await client.post(
            path, json=payload("draft", values | {"payment": str(uuid4())})
        )
        assert tampered.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, tampered.text
        assert (
            tampered.json()["error"]["details"]["validationMessage"]["field"]
            == "paymentItems"
        )
        assert (
            await client.get(path + "/" + parent)
        ).status_code == HTTPStatus.NOT_FOUND
        for key in ids:
            assert (
                await client.get("/api/records/PaymentItem/" + key)
            ).status_code == HTTPStatus.NOT_FOUND
        duplicate = await client.post(
            path, json=payload("draft", values | {"serviceItem": lines[0].record.id})
        )
        assert duplicate.status_code == HTTPStatus.CONFLICT, duplicate.text
        assert duplicate.json()["error"]["details"]["validationMessages"] == [
            {
                "key": "apiValidationUniqueSet",
                "field": "paymentItems",
                "row": None,
                "values": [],
            }
        ]
        headers = {"Idempotency-Key": replay_key("staged payments")}
        result = await client.post(path, headers=headers, json=payload("draft", values))
        assert result.status_code == HTTPStatus.CREATED, result.text
        assert result.json()["id"] == parent
        saved = await client.get(path + "/" + parent)
        assert saved.json()["version"] == result.json()["version"]
        assert result.json()["values"]["amount"] == "5.00"
        replay = await client.post(path, headers=headers, json=payload("draft", values))
        assert replay.status_code == HTTPStatus.CREATED, replay.text
        assert replay.json() == result.json()
        changed = await client.post(
            path, headers=headers, json=payload("draft", values | {"amount": "2.00"})
        )
        assert changed.status_code == HTTPStatus.CONFLICT, changed.text
        for key in ids:
            child = await client.get("/api/records/PaymentItem/" + key)
            assert child.status_code == HTTPStatus.OK
            assert child.json()["values"]["amount"] == "2.50"

    run_http_scenario(scenario, timeout=100)
