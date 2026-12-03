"""Inactive policy source bytes preserve roles, never authorize their reader."""

import json
from dataclasses import replace
from typing import cast
from uuid import UUID, uuid4

import pytest
from pydantic import ValidationError

from mp_crm.core.access.access_plan import compile_access_plan
from mp_crm.core.access.effective_acl import RECORD_ACTIONS, merge_effective_acl
from mp_crm.core.access.models import (
    Permission,
    PermissionAction,
    PermissionScope,
    PolicyState,
)
from mp_crm.core.cache.access_plan_snapshot import (
    AccessPlanCacheContext,
    access_plan_snapshot_key,
)
from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.cache.policy_inputs_snapshot import (
    PolicyInputsCacheContext,
    PolicyInputsWireSnapshot,
    decode_policy_inputs,
    encode_policy_inputs,
    policy_inputs_key,
)
from mp_crm.records.definitions import parse_definition


def _context() -> PolicyInputsCacheContext:
    return PolicyInputsCacheContext(uuid4(), 42, 8)


def _policy() -> PolicyState:
    first = (
        Permission("CacheExample", "read", "all"),
        Permission("CacheExample", "read", "denied", "secret"),
    )
    second = (
        Permission("CacheExample", "read", "all"),
        Permission("CacheExample", "update", "all"),
    )
    return PolicyState(42, (*first, *second), (first, second))


def _wire(context: PolicyInputsCacheContext) -> dict[str, object]:
    return cast(
        "dict[str, object]", json.loads(encode_policy_inputs(_policy(), (), context))
    )


def _json(value: object) -> bytes:
    return json.dumps(value).encode()


def _test_policy(snapshot: PolicyInputsWireSnapshot) -> PolicyState:
    # Only the test oracle reconstructs typed rules for the existing compiler.
    return PolicyState(
        snapshot.policy_revision,
        tuple(
            Permission(item.object_key, item.action, item.scope, item.field_key)
            for item in snapshot.permissions
        ),
        tuple(
            tuple(
                Permission(item.object_key, item.action, item.scope, item.field_key)
                for item in role
            )
            for role in snapshot.roles
        ),
    )


def test_empty_policy_inputs_are_valid_without_inventing_any_grant() -> None:
    context = _context()
    snapshot = decode_policy_inputs(
        encode_policy_inputs(PolicyState(42, ()), (), context), context
    )
    assert isinstance(snapshot, PolicyInputsWireSnapshot)
    assert snapshot.permissions == snapshot.roles == snapshot.active_groups == ()
    assert not hasattr(snapshot, "allows")
    assert not hasattr(snapshot, "authorize")
    assert not hasattr(snapshot, "restore")
    assert not hasattr(snapshot, "to_policy")


@pytest.mark.parametrize("fallback", [False, True])
def test_roundtrip_preserves_role_local_or_and_literal_implicit_role(
    *,
    fallback: bool,
) -> None:
    context = _context()
    policy = _policy()
    workspace = Permission("$admin.crm", "read", "all")
    first_role, second_role = policy.roles
    policy = replace(
        policy,
        permissions=(*policy.permissions, workspace),
        roles=(first_role, (*second_role, workspace)),
    )
    if fallback:
        policy = replace(policy, roles=())
    snapshot = decode_policy_inputs(encode_policy_inputs(policy, (), context), context)
    assert snapshot is not None
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "CacheExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "secret": {"type": "short_text"},
            },
        }
    )
    expected = merge_effective_acl(policy, (definition,))
    actual = merge_effective_acl(_test_policy(snapshot), (definition,))
    assert actual.objects == expected.objects
    assert actual.source_policy == expected.source_policy
    assert (
        definition.field("secret").id in actual.objects[definition.key].read_fields
    ) == (not fallback)
    assert len(snapshot.roles) == len(policy.roles)


def test_common_wildcards_and_existing_record_actions_remain_literal() -> None:
    context = _context()
    rules = tuple(Permission("*", action, "all") for action in (*RECORD_ACTIONS, "*"))
    policy = PolicyState(42, rules, (rules,))
    snapshot = decode_policy_inputs(encode_policy_inputs(policy, (), context), context)
    assert snapshot is not None
    assert _test_policy(snapshot) == policy
    assert snapshot.permissions[-1].action == "*"


def test_empty_explicit_role_is_preserved() -> None:
    context = _context()
    snapshot = decode_policy_inputs(
        encode_policy_inputs(PolicyState(42, (), ((),)), (), context), context
    )
    assert snapshot is not None
    assert snapshot.permissions == ()
    assert snapshot.roles == ((),)


def test_group_wire_order_is_canonical_without_dropping_identities() -> None:
    context = _context()
    groups = (UUID(int=20), UUID(int=10))
    snapshot = decode_policy_inputs(
        encode_policy_inputs(_policy(), groups, context), context
    )
    assert snapshot is not None
    assert snapshot.active_groups == tuple(sorted(groups))


@pytest.mark.parametrize("change", ["actor_id", "policy_revision", "schema_revision"])
def test_old_or_foreign_context_cannot_select_or_decode_current_inputs(
    change: str,
) -> None:
    context = _context()
    current = (
        replace(context, actor_id=uuid4())
        if change == "actor_id"
        else replace(context, **{change: getattr(context, change) + 1})
    )
    assert policy_inputs_key(context) != policy_inputs_key(current)
    assert (
        decode_policy_inputs(encode_policy_inputs(_policy(), (), context), current)
        is None
    )


def test_source_key_does_not_compete_with_the_inactive_derived_plan() -> None:
    context = _context()
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "CacheExample",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        }
    )
    plan_context = AccessPlanCacheContext(
        context.actor_id, _policy(), applied_domain((definition,)), administrator=False
    )
    source_key, plan_key = (
        policy_inputs_key(context),
        access_plan_snapshot_key(plan_context),
    )
    assert source_key.namespace == plan_key.namespace == "effective-authorization"
    assert source_key.identity != plan_key.identity
    assert source_key.storage_key("one") != plan_key.storage_key("one")
    assert source_key.storage_key("one") != source_key.storage_key("restored")
    assert str(context.actor_id) not in source_key.storage_key("one")


@pytest.mark.parametrize("field", ["policy_revision", "schema_revision"])
@pytest.mark.parametrize("value", [True, False, 0, -1, 1.0, "1", None])
def test_context_revisions_require_actual_positive_integers(
    field: str, value: object
) -> None:
    context = _context()
    with pytest.raises(ValueError, match="positive integers"):
        replace(context, **{field: value})


@pytest.mark.parametrize(
    "field", ["format_version", "policy_revision", "schema_revision"]
)
@pytest.mark.parametrize("value", [True, False, 0, -1, 1.0, "1", None, 999])
def test_wire_integer_and_current_version_checks_do_not_coerce(
    field: str, value: object
) -> None:
    context = _context()
    wire = _wire(context)
    wire[field] = value
    assert decode_policy_inputs(_json(wire), context) is None


@pytest.mark.parametrize("revision", [True, 42.0, "42", 43])
def test_encoder_rejects_revision_type_or_marker_mismatch(revision: object) -> None:
    context = _context()
    with pytest.raises(ValueError, match="source context"):
        encode_policy_inputs(
            replace(_policy(), revision=cast("int", revision)), (), context
        )


def test_inconsistent_explicit_roles_are_rejected_by_both_directions() -> None:
    context = _context()
    policy = replace(_policy(), permissions=_policy().permissions[:-1])
    with pytest.raises(ValueError, match="Flattened"):
        encode_policy_inputs(policy, (), context)
    wire = _wire(context)
    wire["permissions"] = cast("list[object]", wire["permissions"])[:-1]
    assert decode_policy_inputs(_json(wire), context) is None


@pytest.mark.parametrize(
    "action", ["create", "delete", "write", "relate", "clear", "*"]
)
def test_field_permission_actions_are_only_read_and_edit(action: str) -> None:
    context = _context()
    rule = Permission("CacheExample", cast("PermissionAction", action), "all", "secret")
    with pytest.raises(ValidationError):
        encode_policy_inputs(PolicyState(42, (rule,), ((rule,),)), (), context)
    wire = _wire(context)
    value = {
        "object_key": "CacheExample",
        "action": action,
        "scope": "all",
        "field_key": "secret",
    }
    wire["permissions"], wire["roles"] = [value], [[value]]
    assert decode_policy_inputs(_json(wire), context) is None


@pytest.mark.parametrize(
    "groups", [(UUID(int=10), UUID(int=10)), ("not-uuid",), (True,)]
)
def test_encoder_rejects_duplicate_or_invalid_group_identities(
    groups: tuple[object, ...],
) -> None:
    context = _context()
    with pytest.raises((ValueError, TypeError)):
        encode_policy_inputs(_policy(), cast("tuple[UUID, ...]", groups), context)


@pytest.mark.parametrize(
    "groups",
    [
        ["not-uuid"],
        [True],
        [10],
        [str(UUID(int=10))] * 2,
        [str(UUID(int=20)), str(UUID(int=10))],
    ],
)
def test_decoder_rejects_duplicate_invalid_or_noncanonical_groups(
    groups: list[object],
) -> None:
    context = _context()
    wire = _wire(context)
    wire["active_groups"] = groups
    assert decode_policy_inputs(_json(wire), context) is None


@pytest.mark.parametrize(
    "field",
    [
        "mode",
        "reference_object",
        "administrator",
        "account",
        "session",
        "token",
        "credential_version",
        "profile",
        "applied_domain",
    ],
)
def test_mode_and_account_material_cannot_enter_base_policy_payload(field: str) -> None:
    context = _context()
    wire = _wire(context)
    wire[field] = None
    assert decode_policy_inputs(_json(wire), context) is None


@pytest.mark.parametrize(
    "field",
    [
        "format_version",
        "kind",
        "proof",
        "actor_id",
        "policy_revision",
        "schema_revision",
        "permissions",
        "roles",
        "active_groups",
    ],
)
def test_partial_policy_payloads_fail_closed(field: str) -> None:
    context = _context()
    wire = _wire(context)
    del wire[field]
    assert decode_policy_inputs(_json(wire), context) is None


@pytest.mark.parametrize(
    "payload", [None, b"", b"not-json", b"null", b"[]", b"true", b"\xff", b"{}"]
)
def test_missing_or_malformed_policy_bytes_are_misses(payload: bytes | None) -> None:
    assert decode_policy_inputs(payload, _context()) is None


@pytest.mark.parametrize("field", ["proof", "actor_id", "kind"])
def test_valid_shape_but_foreign_identity_kind_or_proof_is_a_miss(field: str) -> None:
    context = _context()
    wire = _wire(context)
    wire[field] = {
        "proof": "0" * 64,
        "actor_id": str(uuid4()),
        "kind": "effective-access-plan",
    }[field]
    assert decode_policy_inputs(_json(wire), context) is None


def test_structural_validation_does_not_claim_to_authenticate_a_producer() -> None:
    context = _context()
    wire = _wire(context)
    rule = {"object_key": "*", "action": "read", "scope": "all", "field_key": None}
    wire["permissions"], wire["roles"] = [rule], [[rule]]
    # Actor/marker proof is not a content signature: live consumption must have
    # a separately reviewed authoritative producer/restoration trust boundary.
    snapshot = decode_policy_inputs(_json(wire), context)
    assert snapshot is not None
    assert not hasattr(snapshot, "allows")


@pytest.mark.parametrize("actor", ["not-uuid", True, 1, None])
def test_context_actor_requires_a_uuid(actor: object) -> None:
    with pytest.raises(TypeError, match="UUID actor"):
        PolicyInputsCacheContext(cast("UUID", actor), 42, 8)


@pytest.mark.parametrize("field_key", ["secret", None])
@pytest.mark.parametrize("scope", ["own", "group"])
def test_field_and_assignment_scope_checks_match_the_existing_storage(
    field_key: str | None, scope: str
) -> None:
    context = _context()
    action = "update" if field_key else "assign"
    rule = Permission("CacheExample", action, cast("PermissionScope", scope), field_key)
    with pytest.raises(ValidationError, match="all/denied"):
        encode_policy_inputs(PolicyState(42, (rule,), ((rule,),)), (), context)
    wire = _wire(context)
    value = {
        "object_key": "CacheExample",
        "action": action,
        "scope": scope,
        "field_key": field_key,
    }
    wire["permissions"], wire["roles"] = [value], [[value]]
    assert decode_policy_inputs(_json(wire), context) is None


def test_base_rules_keep_independent_read_edit_grants_for_the_existing_compiler() -> (
    None
):
    context = _context()
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "CacheExample",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        }
    )
    rules = (
        Permission("CacheExample", "read", "denied"),
        Permission("CacheExample", "update", "all"),
    )
    policy = PolicyState(42, rules, (rules,))
    snapshot = decode_policy_inputs(encode_policy_inputs(policy, (), context), context)
    assert snapshot is not None
    actual = _test_policy(snapshot)
    assert actual == policy
    plan = compile_access_plan(
        merge_effective_acl(actual, (definition,)),
        (definition,),
        actor_id=context.actor_id,
    )
    assert plan.objects["CacheExample"].edit.allowed_ids() == frozenset()


def test_permission_fields_reject_foreign_material_instead_of_ignoring_it() -> None:
    context = _context()
    wire = _wire(context)
    rule = {
        "object_key": "CacheExample",
        "action": "read",
        "scope": "all",
        "field_key": None,
        "administrator": True,
    }
    wire["permissions"], wire["roles"] = [rule], [[rule]]
    assert decode_policy_inputs(_json(wire), context) is None
