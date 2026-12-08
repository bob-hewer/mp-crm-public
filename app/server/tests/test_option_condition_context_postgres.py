"""Related drafts, actor operands and workflow mutations share one policy."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.options.queries import OptionQueries
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_available_options import document
from tests.test_available_options_postgres import OBJECT, relation_documents, revision
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def dynamic_documents(*, many: bool = False) -> list[dict[str, object]]:
    sources = relation_documents()
    fields = cast("dict[str, dict[str, object]]", sources[1]["fields"])
    if many:
        fields["customer"]["type"] = "relation_many"
        cast("dict[str, dict[str, object]]", sources[1]["relations"])["customer"][
            "kind"
        ] = "many_to_many"
    for name, source in (("choice", "current"), ("previous", "persisted")):
        cast("dict[str, object]", fields[name]["config"])["optionRules"] = [
            {
                "conditions": [
                    {
                        "field": "amount",
                        "op": "in" if many else "eq",
                        "value": {"$field": "customer.limit"},
                    }
                ],
                "optionKeys": ["a"],
                "input": source,
            },
            {"conditions": [], "optionKeys": ["b"]},
        ]
    return sources


@pytest.mark.parametrize("many", [False, True])
def test_related_scalar_and_collection_drafts_preserve_persisted_snapshot(
    *, many: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(harness, dynamic_documents(many=many))
        writer = await harness.container.get(RecordWriter)
        a = await writer.create(
            "OptionCustomer", {"name": "A", "limit": 10}, actor_id=actor.id
        )
        b = await writer.create(
            "OptionCustomer", {"name": "B", "limit": 20}, actor_id=actor.id
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        initial_relation: object = [str(a.id)] if many else str(a.id)
        changed_relation: object = [str(b.id)] if many else str(b.id)
        created = await commands.create(
            actor.id,
            OBJECT,
            RecordCreate(
                await revision(harness, actor.id),
                {
                    "name": "Related",
                    "amount": 10,
                    "customer": initial_relation,
                    "choice": "a",
                    "previous": "b",
                },
            ),
        )
        updated = await commands.update(
            actor.id,
            OBJECT,
            created.id,
            RecordPatch(
                created.version,
                created.model_revision,
                {
                    "amount": 20,
                    "customer": changed_relation,
                    "choice": "a",
                    "previous": "a",
                },
            ),
        )
        assert updated.values["previous"] == "a"
        queries = await harness.container.get(OptionQueries)
        current = await queries.resolve(
            actor.id,
            OBJECT,
            "choice",
            updated.model_revision,
            {"amount": 10},
            updated.id,
            updated.version,
        )
        persisted = await queries.resolve(
            actor.id,
            OBJECT,
            "previous",
            updated.model_revision,
            {"amount": 10},
            updated.id,
            updated.version,
        )
        assert [
            item["key"] for item in cast("list[dict[str, object]]", current["items"])
        ] == ["b"]
        assert [
            item["key"] for item in cast("list[dict[str, object]]", persisted["items"])
        ] == ["a"]
        assert current["dependencies"] == {
            "current": ["amount", "customer"],
            "persisted": [],
            "related": ["OptionCustomer"],
        }
        before = await queries.resolve(
            actor.id,
            OBJECT,
            "choice",
            updated.model_revision,
            {},
            updated.id,
            updated.version,
        )
        assert [
            item["key"] for item in cast("list[dict[str, object]]", before["items"])
        ] == ["a"]
        await writer.update(
            "OptionCustomer", b.id, b.version, {"limit": 30}, actor_id=actor.id
        )
        refreshed = await queries.resolve(
            actor.id,
            OBJECT,
            "choice",
            updated.model_revision,
            {},
            updated.id,
            updated.version,
        )
        assert [
            item["key"] for item in cast("list[dict[str, object]]", refreshed["items"])
        ] == ["b"]
        assert refreshed["contextRevision"] != before["contextRevision"]
        assert refreshed["dependencies"] == before["dependencies"]

    run_identity_scenario(scenario)


def test_related_source_field_acl_denies_resolver_and_redacts_metadata() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, dynamic_documents())
        writer = await harness.container.get(RecordWriter)
        related = await writer.create(
            "OptionCustomer", {"name": "Protected", "limit": 10}, actor_id=case.admin_id
        )
        await permission_rules(
            harness,
            case,
            Permission(OBJECT, "read", "all"),
            Permission(OBJECT, "create", "all"),
            Permission("OptionCustomer", "read", "all"),
            Permission("OptionCustomer", "read", "denied", "limit"),
        )
        await assign_test_role(harness, case)
        metadata = await client.get(
            f"/api/metadata/objects/{OBJECT}", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        assert "customer.limit" not in metadata.text
        result = await client.post(
            f"/api/options/{OBJECT}/choice/resolve",
            headers=case.member_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "values": {"amount": 10, "customer": str(related.id)},
            },
        )
        assert result.status_code == HTTPStatus.FORBIDDEN, result.text

    run_http_scenario(scenario)


def test_draft_uuid_is_available_to_option_rules() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        draft_id = str(uuid4())
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields["choice"] = {
            "type": "enum",
            "config": {
                "options": ["a", "b"],
                "optionRules": [
                    {
                        "conditions": [
                            {"field": "recordId", "op": "eq", "value": draft_id}
                        ],
                        "optionKeys": ["a"],
                    },
                    {"conditions": [], "optionKeys": ["b"]},
                ],
            },
        }
        await apply_test_definitions(harness, [source])
        model_revision = await revision(harness, case.admin_id)
        options = await client.post(
            f"/api/options/{OBJECT}/choice/resolve",
            headers=case.admin_headers,
            json={"modelRevision": model_revision, "draftRecordId": draft_id},
        )
        assert options.status_code == HTTPStatus.OK, options.text
        assert [item["key"] for item in options.json()["items"]] == ["a"]
        created = await client.post(
            f"/api/records/{OBJECT}",
            headers=case.admin_headers,
            json={
                "modelRevision": model_revision,
                "recordId": draft_id,
                "values": {"name": "Draft option", "choice": "a"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text

    run_http_scenario(scenario)


def test_actor_operand_sees_canonical_default_owner_at_creation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields["owner"] = {"type": "relation"}
        fields["choice"] = {
            "type": "enum",
            "config": {
                "options": ["a", "b"],
                "optionRules": [
                    {
                        "conditions": [
                            {
                                "field": "owner",
                                "op": "eq",
                                "value": {"$context": "current_user"},
                            }
                        ],
                        "optionKeys": ["a"],
                    },
                    {"conditions": [], "optionKeys": ["b"]},
                ],
            },
        }
        source["relations"] = {
            "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"}
        }
        source["access"] = {"ownerField": "owner"}
        await apply_test_definitions(harness, [source])
        options = await (await harness.container.get(OptionQueries)).resolve(
            actor.id, OBJECT, "choice", await revision(harness, actor.id), {}
        )
        assert [
            item["key"] for item in cast("list[dict[str, object]]", options["items"])
        ] == ["a"]
        created = await (await harness.container.get(AuthorizedRecordCommands)).create(
            actor.id,
            OBJECT,
            RecordCreate(
                await revision(harness, actor.id), {"name": "Actor", "choice": "a"}
            ),
        )
        assert created.values["choice"] == "a"

    run_identity_scenario(scenario)


def test_workflow_update_cannot_assign_unavailable_option() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(harness, [document()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            OBJECT, {"name": "Unchanged", "amount": 1, "choice": "a"}, actor_id=actor.id
        )
        workflows = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        await workflows.save(
            actor.id,
            workflow_id,
            0,
            "Unavailable",
            {
                "name": "Unavailable",
                "trigger": {"kind": "action"},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "update",
                            "kind": "update",
                            "label": "Update",
                            "config": {
                                "objectKey": OBJECT,
                                "recordId": str(row.id),
                                "expectedVersion": row.version,
                                "values": {"choice": "b", "name": "Rejected"},
                            },
                        },
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [
                        {"source": "start", "target": "update"},
                        {"source": "update", "target": "end"},
                    ],
                },
            },
        )
        await workflows.publish(actor.id, workflow_id, 1)
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, workflow_id, "unavailable", {})
        worker = await harness.container.get(WorkerHost)
        assert (await next_job(worker.once)).status == "succeeded"
        assert (await next_job(worker.once)).status == "failed"
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "failed"
        persisted = await (await harness.container.get(RecordReader)).get(
            OBJECT, row.id
        )
        assert persisted.version == row.version
        assert persisted.values["choice"] == "a"
        assert persisted.values["name"] == "Unchanged"

    run_identity_scenario(scenario)
