from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import (
    RecordCreate,
    RecordPatch,
    RecordVersionChange,
)
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import execution_context
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.integrations.models import WEBHOOK_HANDLER, SubscriptionCreate
from mp_crm.core.integrations.subscriptions import EventSubscriptions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.ports import WorkerPorts
from tests.execution_support import context, next_job, pending_jobs
from tests.test_access_postgres import (
    BUSINESS,
    permission_rules,
    permit_test_user,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_integration_events_postgres import Transport, queued, webhook_worker

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OWNED_OBJECT = "IntegrationOwned"
EXPECTED_ACL_JOBS = 2


def test_api_acl_registration_and_revocation_preserve_mutations() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            permit_test_user(),
            permit_test_user("update"),
            permit_test_user(scope="denied", field="secret"),
        )
        identities = await harness.container.get(VirtualIdentities)
        grant = await identities.create(
            case.admin_id, display_name="n8n", role_ids=(case.role_id,)
        )
        api_headers = {"Authorization": "Bearer " + grant.token}
        registration = await client.post(
            "/api/integrations/event-subscriptions",
            headers=api_headers,
            json={
                "objectKey": BUSINESS,
                "eventTypes": ["record.update"],
                "webhookUrl": "https://example.test/n8n",
                "secret": "b" * 64,
            },
        )
        assert registration.status_code == HTTPStatus.CREATED, registration.text
        subscription_id = str(registration.json()["id"])
        assert "secret" not in registration.text
        assert (
            await client.get(
                f"/api/integrations/event-subscriptions/{subscription_id}",
                headers=case.member_headers,
            )
        ).status_code == HTTPStatus.NOT_FOUND
        assert (
            await client.get(
                f"/api/integrations/event-subscriptions/{subscription_id}",
                headers=api_headers,
            )
        ).status_code == HTTPStatus.OK
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(case.admin_id)):
            item = await commands.create(
                case.admin_id,
                BUSINESS,
                RecordCreate(
                    case.model_revision, {"name": "Visible", "secret": "Hidden"}
                ),
            )
            item = await commands.update(
                case.admin_id,
                BUSINESS,
                item.id,
                RecordPatch(
                    item.version,
                    item.model_revision,
                    {"name": "Changed", "secret": "Still hidden"},
                ),
            )
        transport = Transport(await harness.container.get(WorkerPorts))
        worker = await webhook_worker(harness, transport)
        assert (await next_job(worker.once)).status == "succeeded"
        assert transport.deliveries[0].event["changedFields"] == ["name", "updatedAt"]
        assert "Still hidden" not in str(transport.deliveries[0])
        current_version = item.version
        for header in ("X-MP-Ignore-N8n-Trigger", "X-MP-Ignore-Workflows"):
            response = await client.patch(
                f"/api/records/{BUSINESS}/{item.id}",
                headers={**api_headers, header: "true"},
                json={
                    "expectedVersion": current_version,
                    "modelRevision": item.model_revision,
                    "values": {"name": header},
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            current_version = RecordResponse.model_validate(response.json()).version
            assert len(await queued(harness)) == 1
        with execution_context(context(case.admin_id)):
            item = await commands.update(
                case.admin_id,
                BUSINESS,
                item.id,
                RecordPatch(
                    current_version, item.model_revision, {"name": "Before revoke"}
                ),
            )
        await permission_rules(harness, case, permit_test_user(scope="denied"))
        assert (await next_job(worker.once)).status == "failed"
        assert len(transport.deliveries) == 1
        with execution_context(context(case.admin_id)):
            item = await commands.update(
                case.admin_id,
                BUSINESS,
                item.id,
                RecordPatch(
                    item.version,
                    item.model_revision,
                    {"name": "Denied subscriber does not poison commit"},
                ),
            )
        assert len(await queued(harness)) == EXPECTED_ACL_JOBS
        assert (
            await client.delete(
                f"/api/integrations/event-subscriptions/{subscription_id}",
                headers=api_headers,
            )
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_own_scope_delete_witness_and_relate_unrelate_use_common_journal() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        applier = await harness.container.get(SchemaApplier)
        definition = parse_definition(
            {
                "formatVersion": 2,
                "key": OWNED_OBJECT,
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text", "required": True},
                    "owner": {"type": "relation"},
                    "parent": {"type": "relation"},
                },
                "relations": {
                    "owner": {
                        "kind": "many_to_one",
                        "sourceField": "owner",
                        "target": "User",
                    },
                    "parent": {
                        "kind": "many_to_one",
                        "sourceField": "parent",
                        "target": OWNED_OBJECT,
                    },
                },
                "access": {"ownerField": "owner"},
            }
        )
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [definition])
        catalogue = await harness.container.get(AccessCatalogue)
        role = await catalogue.create(admin.id, "Role", {"name": "Own records"})
        policies = await harness.container.get(RolePolicies)
        repository = await harness.container.get(IAccessRepository)
        uow = await harness.container.get(IUnitOfWork)
        await policies.replace(
            admin.id,
            role.id,
            await uow.execute(repository.revision),
            (
                Permission("$admin.crm", "read", "all"),
                Permission(OWNED_OBJECT, "read", "own"),
            ),
        )
        identities = await harness.container.get(VirtualIdentities)
        grant = await identities.create(
            admin.id, display_name="Scoped n8n", role_ids=(role.id,)
        )
        api_id = grant.identity.user.id
        authorization = await harness.container.get(RecordAuthorization)

        async def revision() -> str:
            return (await authorization.resolve(admin.id, OWNED_OBJECT)).model_revision

        model_revision = await uow.execute(revision)
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(admin.id)):
            own = await commands.create(
                admin.id,
                OWNED_OBJECT,
                RecordCreate(model_revision, {"name": "Own", "owner": str(api_id)}),
            )
            other = await commands.create(
                admin.id, OWNED_OBJECT, RecordCreate(model_revision, {"name": "Other"})
            )
        subscriptions = await harness.container.get(EventSubscriptions)
        await subscriptions.create(
            api_id,
            SubscriptionCreate(
                objectKey=OWNED_OBJECT,
                eventTypes=["record.delete"],
                webhookUrl="https://example.test/own",
                secret="c" * 64,
            ),
        )
        await subscriptions.create(
            admin.id,
            SubscriptionCreate(
                objectKey=OWNED_OBJECT,
                eventTypes=["relation.link", "relation.unlink"],
                webhookUrl="https://example.test/relations",
                secret="d" * 64,
            ),
        )
        with execution_context(context(admin.id)):
            own = await commands.update(
                admin.id,
                OWNED_OBJECT,
                own.id,
                RecordPatch(own.version, model_revision, {"parent": str(other.id)}),
            )
            own = await commands.update(
                admin.id,
                OWNED_OBJECT,
                own.id,
                RecordPatch(own.version, model_revision, {"parent": None}),
            )
        transport = Transport(await harness.container.get(WorkerPorts))
        worker = await webhook_worker(harness, transport)
        assert (await next_job(worker.once)).status == "succeeded"
        assert (await next_job(worker.once)).status == "succeeded"
        assert [delivery.event["type"] for delivery in transport.deliveries] == [
            "relation.link",
            "relation.unlink",
        ]
        with execution_context(context(admin.id)):
            await commands.delete(
                admin.id,
                OWNED_OBJECT,
                own.id,
                RecordVersionChange(own.version, model_revision),
            )
            await commands.delete(
                admin.id,
                OWNED_OBJECT,
                other.id,
                RecordVersionChange(other.version, model_revision),
            )
        while (
            await next_job(
                worker.once,
                pending_work=lambda: pending_jobs(harness.database, (WEBHOOK_HANDLER,)),
            )
        ).status != "idle":
            pass
        scoped = [
            delivery
            for delivery in transport.deliveries
            if delivery.webhook_url.endswith("/own")
        ]
        assert len(scoped) == 1
        assert scoped[0].event["recordId"] == str(own.id)

    run_identity_scenario(scenario)
