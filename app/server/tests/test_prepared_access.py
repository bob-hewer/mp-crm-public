"""Prepared publication binds fresh definitions without grant compilation."""

import asyncio
from dataclasses import replace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

from mp_crm.core.access.access_plan import (
    PreparedAccessPlan,
    bind_prepared_access_plan,
    compile_access_plan,
    prepare_access_plan,
)
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.effective_acl import RECORD_ACTIONS, merge_effective_acl
from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.access.operation_state import AccessOperationState
from mp_crm.core.cache.access_plan_snapshot import (
    AccessPlanCacheContext,
    decode_access_plan_snapshot,
    encode_access_plan_snapshot,
    restore_prepared_access_plan,
)
from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.records.selection import RowVisibility
from mp_crm.relations.graph import RelationGraph
from tests.test_effective_acl_cache import definition_with_fields


@pytest.mark.parametrize("object_count", [10, 100, 1000])
def test_binding_only_materializes_the_requested_object(object_count: int) -> None:
    template = definition_with_fields(20)
    definitions = tuple(
        replace(template, id=uuid4(), key=f"Lazy{index}")
        for index in range(object_count)
    )
    policy = PolicyState(1, (Permission("*", "*", "all"),))
    prepared = prepare_access_plan(
        compile_access_plan(merge_effective_acl(policy, definitions), definitions)
    )
    with patch(
        "mp_crm.core.access.access_plan._visibility",
        return_value=RowVisibility(unrestricted=True),
    ) as bind:
        plan = bind_prepared_access_plan(
            prepared,
            definitions,
            policy=policy,
            graph=RelationGraph(definitions),
            actor_id=uuid4(),
            groups=(),
        )
        assert len(plan.objects) == object_count
        assert tuple(plan.objects) == tuple(item.key for item in definitions)
        assert bind.call_count == 0
        first = plan.objects[definitions[0].key]
        assert plan.objects[definitions[0].key] is first
        assert bind.call_count == len(RECORD_ACTIONS)
        assert first.definition is definitions[0]
        with pytest.raises(KeyError):
            _ = plan.objects["Missing"]
        assert bind.call_count == len(RECORD_ACTIONS)


def test_prepared_binding_preserves_current_policy_identity_without_compilation() -> (
    None
):
    definition = definition_with_fields(10)
    policy = PolicyState(1, (Permission(definition.key, "*", "all"),))
    prepared = prepare_access_plan(
        compile_access_plan(merge_effective_acl(policy, (definition,)), (definition,))
    )
    current = replace(
        definition, fields=tuple(replace(field) for field in definition.fields)
    )
    current_policy = replace(policy)
    with patch(
        "mp_crm.core.access.access_plan.compile_fields", side_effect=AssertionError
    ):
        bound = bind_prepared_access_plan(
            prepared,
            (current,),
            policy=current_policy,
            graph=RelationGraph((current,)),
            actor_id=uuid4(),
            groups=(),
        )
    assert bound.acl.source_policy is current_policy
    assert bound.objects[current.key].definition is current
    assert bound.objects[current.key].field_definitions["name"] is current.field("name")
    assert bound.objects[current.key].read is prepared.objects[current.key].read


def test_wire_restore_binds_without_recompiling() -> None:
    definition = definition_with_fields(10)
    policy = PolicyState(1, (Permission(definition.key, "*", "all"),))
    actor = uuid4()
    graph = RelationGraph((definition,))
    context = AccessPlanCacheContext(
        actor, policy, applied_domain((definition,)), administrator=False, graph=graph
    )
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)),
        (definition,),
        graph=graph,
        actor_id=actor,
    )
    payload = encode_access_plan_snapshot(plan, context)
    with (
        patch(
            "mp_crm.core.access.access_plan.compile_fields", side_effect=AssertionError
        ),
        patch(
            "mp_crm.core.cache.access_plan_snapshot.compile_fields",
            side_effect=AssertionError,
        ),
    ):
        wire = decode_access_plan_snapshot(payload, context)
        assert wire is not None
        restored = restore_prepared_access_plan(wire, context)
        bound = bind_prepared_access_plan(
            restored,
            (definition,),
            policy=policy,
            graph=graph,
            actor_id=actor,
            groups=(),
        )
    assert bound.objects[definition.key].read == plan.objects[definition.key].read
    assert bound.acl == plan.acl


def test_ready_publication_is_not_lru_and_reads_do_not_compile() -> None:
    async def scenario() -> None:
        definition = definition_with_fields(10)
        definitions = (definition,)
        policy = PolicyState(1, (Permission(definition.key, "*", "all"),))
        policies = MagicMock()
        policies.active_groups = AsyncMock(return_value=())
        authorizer = RecordAuthorization(MagicMock(), policies)
        waiter = AsyncMock()
        authorizer.configure_prepared_access(waiter)
        ready: dict[tuple[object, ...], PreparedAccessPlan] = {}
        actors = [uuid4() for _ in range(80)]
        for actor in actors:
            authorizer.warm_prepared_actor(
                ready,
                actor,
                policy,
                administrator=False,
                groups=(),
                definitions=definitions,
            )
        authorizer.publish_prepared_access(ready)
        with (
            patch(
                "mp_crm.core.access.authorization.compile_access_plan",
                side_effect=AssertionError,
            ),
            patch(
                "mp_crm.core.access.authorization.merge_effective_acl",
                side_effect=AssertionError,
            ),
        ):
            for actor in (actors[0], actors[-1]):
                state = AccessOperationState()
                state.definitions = definitions
                state.graph = RelationGraph(definitions)
                plan = await authorizer._prepared_plan(  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001
                    state, actor, policy, administrator=False, granted_key=None
                )
                assert plan.actor_id == actor
            updated: dict[tuple[object, ...], PreparedAccessPlan] = {}
            authorizer.warm_prepared_actor(
                updated,
                actors[0],
                replace(policy, revision=2),
                administrator=False,
                groups=(),
                definitions=definitions,
            )
            assert all(
                value.acl.policy_revision == policy.revision + 1
                for value in updated.values()
            )
            with pytest.raises(AccessSchemaError):
                await authorizer._prepared_plan(  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001
                    state, uuid4(), policy, administrator=False, granted_key=None
                )
        waiter.assert_awaited_once()

    asyncio.run(scenario())
