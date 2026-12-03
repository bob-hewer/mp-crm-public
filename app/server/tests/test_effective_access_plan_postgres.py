"""Transaction-local ACL reuse, authoritative invalidation and stored projection."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import ConcurrentUnitOfWorkError, IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.access.models import BindingKind
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_plan_reuse_is_transaction_actor_and_reference_scoped() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        uow = await harness.container.get(IUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)
        policies = await harness.container.get(IAccessRepository)

        async def operation() -> RecordDecision:
            member = await authorization.resolve(case.member_id, BUSINESS)
            assert await authorization.resolve(case.member_id, BUSINESS) is member
            assert (
                await uow.execute(
                    lambda: authorization.resolve(case.member_id, BUSINESS)
                )
                is member
            )
            state = await policies.operation_state()
            administrator = await authorization.resolve(case.admin_id, BUSINESS)
            assert administrator.access_plan is not member.access_plan
            assert administrator.access_plan is not None
            assert "User" in administrator.access_plan.objects
            assert administrator.access_plan.acl.source_policy is administrator.policy
            assert administrator.field_writable("name", "update")
            assert not member.field_writable("name", "update")
            profile = await authorization.resolve(
                case.member_id, "User", reference=True, self_profile=True
            )
            assert profile.access_plan is not member.access_plan
            assert profile.field_readable("displayName")
            assert await authorization.resolve(case.member_id, BUSINESS) is member
            with pytest.raises(AccessDeniedError):
                await authorization.resolve(case.member_id, "User", reference=True)
            # Inherited context does not allow another task to use this session.
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(policies.operation_state())
            assert await policies.operation_state() is state
            return member

        first = await uow.execute(operation)
        second = await uow.execute(operation)
        assert first is not second
        assert first.access_plan is not second.access_plan

    run_http_scenario(scenario)


def test_policy_membership_group_and_user_changes_invalidate_same_uow() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        uow = await harness.container.get(IUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)
        policies = await harness.container.get(IAccessRepository)
        bindings = await harness.container.get(AccessBindings)
        catalogue = await harness.container.get(AccessCatalogue)
        reader = await harness.container.get(RecordReader)
        people = await harness.container.get(UserAdministration)

        async def operation() -> None:
            first = await authorization.resolve(case.member_id, BUSINESS)
            await permission_rules(
                harness,
                case,
                Permission(BUSINESS, "read", "all"),
                Permission(BUSINESS, "read", "denied", "secret"),
            )
            restricted = await authorization.resolve(case.member_id, BUSINESS)
            assert restricted is not first
            assert not restricted.field_readable("secret")
            changes: tuple[tuple[BindingKind, UUID, UUID], ...] = (
                ("group_member", case.group_id, case.member_id),
                ("group_role", case.group_id, case.role_id),
            )
            for kind, source, target in changes:
                await bindings.set(
                    case.admin_id,
                    BindingChange(
                        kind, source, target, await policies.revision(), enabled=True
                    ),
                )
            await assign_test_role(harness, case, enabled=False)
            inherited = await authorization.resolve(case.member_id, BUSINESS)
            assert inherited.groups == (case.group_id,)
            group = await reader.get("Group", case.group_id)
            disabled = await catalogue.set_disabled(
                case.admin_id, "Group", group.id, group.version, disabled=True
            )
            with pytest.raises(AccessDeniedError):
                await authorization.resolve(case.member_id, BUSINESS)
            await catalogue.set_disabled(
                case.admin_id, "Group", group.id, disabled.version, disabled=False
            )
            assert (await authorization.resolve(case.member_id, BUSINESS)).allows(
                "read"
            )
            member = await reader.get("User", case.member_id)
            await people.set_blocked(
                case.admin_id, member.id, member.version, blocked=True
            )
            with pytest.raises(AccessDeniedError):
                await authorization.resolve(case.member_id, BUSINESS)

        await uow.execute(operation)

    run_http_scenario(scenario)


def test_schema_publication_invalidates_same_uow_plan_and_field_domain() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)
        applier = await harness.container.get(SchemaApplier)

        async def operation() -> None:
            first = await authorization.resolve(case.member_id, BUSINESS)
            document = business_definition()
            cast("dict[str, object]", document["fields"])["extra"] = {
                "type": "short_text"
            }
            await applier.apply_definitions(
                await raw.session.connection(), [parse_definition(document)]
            )
            current = await authorization.resolve(case.member_id, BUSINESS)
            assert current.access_plan is not first.access_plan
            assert current.model_revision != first.model_revision
            assert current.field_readable("extra")
            assert current.definition.id == first.definition.id
            assert (
                current.definition.field("name").id == first.definition.field("name").id
            )
            assert first.access_plan is not None
            assert not first.access_plan.objects[BUSINESS].read.allows(
                current.definition.field("extra").id
            )

        await uow.execute(operation)

    run_http_scenario(scenario)


def test_projection_is_optional_narrow_and_bound_to_applied_ids() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)
        row = await writer.create(
            BUSINESS, {"name": "A", "secret": "Internal", "priority": 9}
        )
        decision = await uow.execute(
            lambda: authorization.resolve(case.admin_id, BUSINESS)
        )
        projection = RecordProjection(
            decision.definition.id, frozenset({decision.definition.field("name").id})
        )
        narrow = await reader.get(BUSINESS, row.id, projection=projection)
        assert narrow.values == {"name": "A"}
        assert narrow.id == row.id
        assert narrow.version == row.version
        assert (await reader.list(BUSINESS, 50, 0, projection=projection))[
            0
        ].values == {"name": "A"}
        empty = RecordProjection(decision.definition.id, frozenset())
        assert (await reader.get(BUSINESS, row.id, projection=empty)).values == {}
        # Internal readers and mutation validation retain full data by default.
        assert (await reader.get(BUSINESS, row.id)).values == row.values
        for invalid in (
            RecordProjection(uuid4(), projection.field_ids),
            RecordProjection(decision.definition.id, frozenset({uuid4()})),
        ):
            with pytest.raises(RecordError, match="projection"):
                await reader.get(BUSINESS, row.id, projection=invalid)

    run_http_scenario(scenario)
