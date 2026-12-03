"""Pipeline creation sees the canonical intended self-owner before edge writes."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.records.writer import RecordWriter
from tests.replay_support import replay_key
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBJECT = "PipelineOwner"


def test_start_stage_owner_requirement_uses_existing_self_initialization() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": OBJECT,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "owner": {"type": "relation"},
                    },
                    "relations": {
                        "owner": {
                            "kind": "many_to_one",
                            "sourceField": "owner",
                            "target": "User",
                        }
                    },
                    "access": {"ownerField": "owner"},
                }
            ],
        )
        service = await harness.container.get(PipelineAdministration)
        activated = await service.activate(actor.id, OBJECT, None)
        config = PipelineConfiguration.model_validate(
            {key: value for key, value in activated.items() if key != "revision"}
        )
        pipeline = config.default.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"required_fields": ("owner",)})
                    if stage.role == "start"
                    else stage
                    for stage in config.default.stages
                )
            }
        )
        await service.put(
            actor.id, OBJECT, config.model_copy(update={"pipelines": (pipeline,)}), 1
        )
        uow = await harness.container.get(IUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)

        async def model_revision() -> str:
            return (await authorization.resolve(actor.id, OBJECT)).model_revision

        revision = await uow.execute(model_revision, read=True)
        commands = await harness.container.get(AuthorizedRecordCommands)
        command = RecordCreate(
            revision, {"name": "Implicit owner"}, replay_key("owner-default")
        )
        created = await commands.create(actor.id, OBJECT, command)
        replayed = await commands.create(actor.id, OBJECT, command)
        assert replayed.id == created.id
        relations = await harness.container.get(AuthorizedRelations)

        async def owner_value() -> object:
            return await relations.field_value(actor.id, OBJECT, created.id, "owner")

        assert await uow.execute(owner_value, read=True) == str(actor.id)
        state = await service.record(actor.id, OBJECT, created.id)
        assert len(cast("list[object]", state["history"])) == 1

    run_identity_scenario(scenario)


def test_status_field_acl_hides_pipeline_configuration_and_record_state() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        service = await harness.container.get(PipelineAdministration)
        await service.activate(case.admin_id, BUSINESS, None)
        row = await (await harness.container.get(RecordWriter)).create(
            BUSINESS, {"name": "Protected stage"}, actor_id=case.admin_id
        )
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "status"),
        )
        await assign_test_role(harness, case)
        path = f"/api/pipelines/{BUSINESS}"
        config = await client.get(path, headers=case.member_headers)
        state = await client.get(
            f"{path}/records/{row.id}", headers=case.member_headers
        )
        assert config.status_code == HTTPStatus.FORBIDDEN
        assert state.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
