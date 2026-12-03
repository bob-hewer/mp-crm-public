"""Canonical merge and compact plans preserve actual additive role semantics."""

from dataclasses import replace
from itertools import permutations, product
from typing import Literal, cast
from uuid import uuid4

import pytest

from mp_crm.calculations.specs import CalculationSpec
from mp_crm.core.access.access_plan import compile_access_plan, compile_fields
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.models import Permission, PermissionScope, PolicyState
from mp_crm.records.definitions import parse_definition
from mp_crm.records.field_catalogue import ENVELOPE_KEYS, readable_fields
from mp_crm.records.models import ObjectDefinition
from mp_crm.relations.graph import RelationGraph


def _definition(count: int = 100) -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "AccessExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **{
                    f"field{index}": {"type": "short_text"} for index in range(1, count)
                },
            },
        }
    )


def _policy(*roles: tuple[Permission, ...]) -> PolicyState:
    return PolicyState(
        42,
        (
            Permission("$admin.crm", "read", "all"),
            *(rule for role in roles for rule in role),
        ),
        roles,
    )


def _expected_grant(policy: PolicyState, field: str, action: str) -> bool:
    """Naive rule oracle, independent of canonical indexes and compiled sets."""
    for role in policy.roles:
        explicit = tuple(
            rule
            for rule in role
            if rule.field_key == field
            and rule.action in {"update" if action == "create" else action, "*"}
        )
        if explicit:
            if any(rule.scope == "all" for rule in explicit):
                return True
        elif any(
            rule.field_key is None
            and rule.action in {action, "*"}
            and rule.scope in {"own", "group", "all"}
            for rule in role
        ):
            return True
    return False


def test_role_local_overrides_merge_additively_before_compilation() -> None:
    definition = _definition(3)
    restricted = (
        Permission(definition.key, "read", "all"),
        Permission(definition.key, "read", "denied", "field1"),
    )
    broad = (Permission(definition.key, "read", "all"),)
    for roles in permutations((restricted, broad)):
        acl = merge_effective_acl(_policy(*roles), (definition,))
        assert acl.objects[definition.key].read_fields == frozenset(
            field.id for field in readable_fields(definition)
        )
        plan = compile_access_plan(acl, (definition,)).objects[definition.key]
        assert plan.read.representation == "FULL"
    single = merge_effective_acl(_policy(restricted), (definition,))
    assert (
        definition.field("field1").id not in single.objects[definition.key].read_fields
    )


@pytest.mark.parametrize(
    ("allowed_count", "representation", "members"),
    [
        (100, "FULL", 0),
        (97, "ALL_EXCEPT", 3),
        (4, "ONLY", 4),
        (0, "NONE", 0),
    ],
)
@pytest.mark.parametrize("action", ["read", "update"])
def test_final_cardinality_selects_read_and_edit_representation(
    allowed_count: int,
    representation: str,
    members: int,
    action: Literal["read", "update"],
) -> None:
    definition = _definition(100 - len(ENVELOPE_KEYS) if action == "read" else 100)
    domain = readable_fields(definition) if action == "read" else definition.fields
    role = (
        Permission(definition.key, "read", "all"),
        Permission(definition.key, "update", "all"),
        *(
            Permission(definition.key, action, "denied", field.key)
            for field in domain[allowed_count:]
        ),
    )
    acl = merge_effective_acl(_policy(role), (definition,))
    plan = compile_access_plan(acl, (definition,)).objects[definition.key]
    fields = plan.read if action == "read" else plan.edit
    assert fields.representation == representation
    assert len(fields.members) == members
    assert len(fields.allowed_ids()) == allowed_count
    assert not fields.allows(uuid4())


def test_half_cardinality_keeps_a_compact_side_without_special_semantics() -> None:
    ids = frozenset(uuid4() for _ in range(10))
    allowed = frozenset(tuple(ids)[:5])
    plan = compile_fields(ids, allowed)
    assert len(plan.members) == len(allowed)
    assert plan.allowed_ids() == allowed


@pytest.mark.parametrize("scope", ["denied", "own", "group", "all"])
def test_scope_order_and_definition_prerequisites_match_existing_decision(
    scope: PermissionScope,
) -> None:
    definition = replace(_definition(2), owner_field="name", group_field="field1")
    policy = _policy(
        (Permission(definition.key, "read", "own"),),
        (Permission(definition.key, "read", scope),),
    )
    acl = merge_effective_acl(policy, (definition,))
    expected = "own" if scope == "denied" else scope
    assert acl.objects[definition.key].scopes["read"] == expected
    unmapped = replace(definition, owner_field=None, group_field=None)
    assert merge_effective_acl(policy, (unmapped,)).objects[definition.key].scopes[
        "read"
    ] == ("all" if scope == "all" else "denied")


def test_invalid_persisted_scope_still_fails_closed() -> None:
    definition = _definition(2)
    policy = _policy(
        (
            Permission(definition.key, "read", "all"),
            Permission(definition.key, "read", cast("PermissionScope", "invalid")),
        ),
    )
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)), (definition,)
    )
    assert plan.objects[definition.key].scopes["read"] == "denied"
    assert plan.objects[definition.key].read.representation == "NONE"


def test_initial_values_preserve_edit_rule_and_create_inheritance() -> None:
    definition = _definition(3)
    policy = _policy(
        (
            Permission(definition.key, "read", "all"),
            Permission(definition.key, "create", "all"),
            Permission(definition.key, "update", "denied", "field1"),
        ),
    )
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)), (definition,)
    ).objects[definition.key]
    assert plan.edit.representation == "NONE"
    assert plan.initial_values.allows(definition.field("name").id)
    assert not plan.initial_values.allows(definition.field("field1").id)
    assert plan.initial_values.allows(definition.field("field2").id)
    decision = RecordDecision(definition, policy)
    for field in definition.fields:
        assert plan.initial_values.allows(field.id) == decision.field_writable(
            field.key, "create"
        )


def test_metadata_and_read_constraints_apply_even_to_administrator() -> None:
    base = _definition(6)
    fields = (
        base.fields[0],
        replace(base.fields[1], api_read=False),
        replace(base.fields[2], api_write=False),
        replace(base.fields[3], archived=True),
        replace(
            base.fields[4], calculation=CalculationSpec("formula", expression="name")
        ),
        replace(base.fields[5], editability="read_only_after_create"),
    )
    definition = replace(base, fields=fields)
    policy = _policy()
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,), administrator=True), (definition,)
    ).objects[definition.key]
    assert plan.read.allowed_ids() == frozenset(
        field.id for field in (fields[0], fields[2], fields[4], fields[5])
    ) | {
        field.id for field in readable_fields(definition) if field.storage == "envelope"
    }
    assert plan.edit.allowed_ids() == frozenset({fields[0].id})
    assert plan.initial_values.allowed_ids() == frozenset({fields[0].id, fields[5].id})
    assert plan.inverse_edit.allowed_ids() == plan.initial_values.allowed_ids()


def test_hidden_input_does_not_hide_published_computed_output() -> None:
    base = _definition(3)
    definition = replace(
        base,
        fields=(
            base.fields[0],
            base.fields[1],
            replace(
                base.fields[2],
                calculation=CalculationSpec("formula", expression="field1"),
            ),
        ),
    )
    policy = _policy(
        (
            Permission(definition.key, "read", "all"),
            Permission(definition.key, "read", "denied", "field1"),
            Permission(definition.key, "update", "all"),
        ),
    )
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)), (definition,)
    ).objects[definition.key]
    assert not plan.read.allows(definition.field("field1").id)
    assert plan.read.allows(definition.field("field2").id)
    assert not plan.edit.allows(definition.field("field2").id)


def test_wildcard_object_actions_preserve_existing_record_operations() -> None:
    definition = _definition(3)
    policy = _policy((Permission("*", "*", "all"),))
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)), (definition,)
    ).objects[definition.key]
    assert set(plan.scopes.values()) == {"all"}
    assert all(visibility.unrestricted for visibility in plan.row_visibility.values())
    assert plan.read.representation == plan.edit.representation == "FULL"


def test_role_combinations_preserve_read_and_edit_gating() -> None:
    base = _definition(4)
    definition = replace(
        base,
        fields=(
            base.fields[0],
            replace(base.fields[1], editability="read_only_after_create"),
            replace(base.fields[2], api_write=False),
            base.fields[3],
        ),
    )
    read = Permission(definition.key, "read", "all")
    edit = Permission(definition.key, "update", "all")
    create = Permission(definition.key, "create", "all")
    roles = (
        (),
        (read,),
        (read, edit, create),
        (read, edit, create, Permission(definition.key, "read", "denied", "field3")),
        (read, edit, create, Permission(definition.key, "update", "denied", "field3")),
        (Permission(definition.key, "read", "all", "field3"),),
        (Permission("*", "*", "all"),),
    )
    for first, second in product(roles, repeat=2):
        policy = _policy(first, second)
        canonical = merge_effective_acl(policy, (definition,))
        plan = compile_access_plan(canonical, (definition,)).objects[definition.key]
        for field in definition.fields:
            readable = any(
                rule == read or rule.action == "*" for rule in (*first, *second)
            ) and _expected_grant(policy, field.key, "read")
            writable = readable and field.api_write
            update_allowed = any(
                rule == edit or rule.action == "*" for rule in (*first, *second)
            ) and _expected_grant(policy, field.key, "update")
            create_allowed = any(
                rule == create or rule.action == "*" for rule in (*first, *second)
            ) and _expected_grant(policy, field.key, "create")
            assert plan.read.allows(field.id) == readable
            assert plan.edit.allows(field.id) == (
                writable
                and update_allowed
                and field.editability != "read_only_after_create"
            )
            assert plan.initial_values.allows(field.id) == (writable and create_allowed)
            assert plan.inverse_edit.allows(field.id) == (writable and update_allowed)


@pytest.mark.parametrize("scope", ["denied", "own", "group", "all"])
def test_compiled_visibility_uses_actor_and_group_relations(
    scope: PermissionScope,
) -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "AccessExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "owner": {"type": "relation"},
                "groups": {"type": "relation"},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                },
                "groups": {
                    "kind": "many_to_one",
                    "sourceField": "groups",
                    "target": "Group",
                },
            },
            "access": {"ownerField": "owner", "groupField": "groups"},
        }
    )
    targets = tuple(
        parse_definition(
            {
                "formatVersion": 2,
                "key": key,
                "titleField": "name",
                "fields": {"name": {"type": "short_text"}},
            }
        )
        for key in ("User", "Group")
    )
    definitions = (definition, *targets)
    graph = RelationGraph(definitions)
    actor, group = uuid4(), uuid4()
    policy = _policy((Permission(definition.key, "read", scope),))
    canonical = merge_effective_acl(policy, definitions)
    plan = compile_access_plan(
        canonical, definitions, graph=graph, actor_id=actor, groups=(group,)
    ).objects[definition.key]
    decision = RecordDecision(
        definition, policy, actor_id=actor, groups=(group,), graph=graph
    )
    assert plan.row_visibility["read"] == decision.visibility("read")
    assert plan.row_visibility["update"] == decision.visibility("update")


def test_allow_complement_is_bound_to_the_compiled_field_domain() -> None:
    definition = _definition(5)
    policy = _policy(
        (
            Permission(definition.key, "read", "all"),
            Permission(definition.key, "read", "denied", "field4"),
        ),
    )
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)), (definition,)
    ).objects[definition.key]
    assert plan.read.representation == "ALL_EXCEPT"
    # Even a broad complement cannot grant a field identity it was never compiled for.
    replacement = replace(definition.field("field1"), id=uuid4())
    assert not plan.read.allows(replacement.id)


@pytest.mark.parametrize("allowed_count", [0, 4, 97, 100])
def test_public_projection_uses_final_allow_sets_without_mutating_values(
    allowed_count: int,
) -> None:
    definition = _definition()
    role = (
        Permission(definition.key, "read", "all"),
        *(
            Permission(definition.key, "read", "denied", field.key)
            for field in definition.fields[allowed_count:]
        ),
    )
    access = compile_access_plan(
        merge_effective_acl(_policy(role), (definition,)), (definition,)
    ).objects[definition.key]
    values = {field.key: index for index, field in enumerate(definition.fields)}
    before = dict(values)
    expected = {
        field.key: values[field.key] for field in definition.fields[:allowed_count]
    }
    assert access.project_values(values) == expected
    assert values == before


def test_related_decision_reuses_root_plan_but_selects_target_object() -> None:
    source = _definition(3)
    target = replace(_definition(3), key="Target")
    definitions = (source, target)
    graph = RelationGraph(definitions)
    policy = _policy(
        (
            Permission(source.key, "read", "all"),
            Permission(target.key, "read", "all"),
            Permission(target.key, "read", "denied", "field1"),
        )
    )
    access = compile_access_plan(
        merge_effective_acl(policy, definitions), definitions, graph=graph
    )
    decision = RecordDecision(source, policy, graph=graph, access_plan=access)
    related = replace(decision, definition=target)
    assert related.access_plan is decision.access_plan
    assert decision.field_readable("field1")
    assert not related.field_readable("field1")
    assert related.read_projection().object_id == target.id


def test_archived_object_does_not_require_an_active_relation_endpoint() -> None:
    definition = replace(_definition(2), archived=True, owner_field="field1")
    graph = RelationGraph(())
    policy = _policy((Permission(definition.key, "read", "own"),))
    plan = compile_access_plan(
        merge_effective_acl(policy, (definition,)),
        (definition,),
        graph=graph,
        actor_id=uuid4(),
    )
    assert not plan.objects[definition.key].row_visibility["read"].alternatives
