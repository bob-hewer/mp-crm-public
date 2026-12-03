"""Cross-operation grant reuse must not retain mutable metadata or stale rights."""

from dataclasses import replace
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.core.access.access_plan import compile_access_plan
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.models import (
    Permission,
    PermissionScope,
    PolicyState,
    RecordAction,
)
from mp_crm.records.definitions import parse_definition
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.models import ObjectDefinition


def definition_with_fields(count: int) -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "CachedAccess",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **{
                    f"field{index}": {"type": "short_text"} for index in range(1, count)
                },
            },
        }
    )


def test_equal_authoritative_inputs_reuse_only_immutable_grants() -> None:
    definition = definition_with_fields(10)
    policy = PolicyState(
        1,
        (
            Permission("$admin.crm", "read", "all"),
            Permission(definition.key, "read", "all"),
        ),
    )
    first = merge_effective_acl(policy, (definition,))
    current = replace(definition, fields=tuple(replace(f) for f in definition.fields))
    current_policy = replace(policy)
    second = merge_effective_acl(current_policy, (current,))
    assert second.objects is first.objects
    assert second.source_policy is current_policy
    assert (
        compile_access_plan(second, (current,)).objects[current.key].definition
        is current
    )
    with pytest.raises(TypeError):
        cast(
            "dict[RecordAction, PermissionScope]", first.objects[definition.key].scopes
        )["read"] = "denied"


def test_same_revision_does_not_alias_roles_or_reference_grants() -> None:
    definition = definition_with_fields(3)
    read = Permission(definition.key, "read", "all")
    deny = Permission(definition.key, "read", "denied", "field1")
    together = PolicyState(
        1, (Permission("$admin.crm", "read", "all"), read, deny), ((read, deny),)
    )
    separate = replace(together, roles=((read,), (deny,)))
    restricted = merge_effective_acl(together, (definition,))
    broad = merge_effective_acl(separate, (definition,))
    field = definition.field("field1").id
    assert field not in restricted.objects[definition.key].read_fields
    assert field in broad.objects[definition.key].read_fields
    revoked = merge_effective_acl(PolicyState(1, ()), (definition,))
    assert not revoked.objects[definition.key].read_fields
    admin = merge_effective_acl(PolicyState(1, ()), (definition,), administrator=True)
    assert field in admin.objects[definition.key].read_fields
    assert merge_effective_acl(together, (definition,)) is restricted


def test_identity_domain_and_owner_changes_cannot_reuse_old_grants() -> None:
    definition = definition_with_fields(3)
    policy = PolicyState(
        1,
        (
            Permission("$admin.crm", "read", "all"),
            Permission(definition.key, "read", "own"),
        ),
    )
    missing_owner = merge_effective_acl(policy, (definition,))
    assert missing_owner.objects[definition.key].scopes["read"] == "denied"
    owned = replace(definition, owner_field="owner")
    old = merge_effective_acl(policy, (owned,))
    assert old.objects[definition.key].scopes["read"] == "own"
    fields = tuple(replace(f, id=uuid4()) for f in owned.fields)
    recreated = replace(owned, fields=fields)
    fresh = merge_effective_acl(policy, (recreated,))
    assert fresh.objects[definition.key].read_fields == frozenset(
        f.id for f in readable_fields(recreated)
    )
    assert (
        fresh.objects[definition.key].read_fields
        & old.objects[definition.key].read_fields
    ) == {
        field.id for field in readable_fields(recreated) if field.storage == "envelope"
    }
    revised = merge_effective_acl(replace(policy, revision=2), (owned,))
    assert revised.policy_revision == policy.revision + 1


def test_applicability_is_compiled_from_current_metadata_after_grant_hit() -> None:
    definition = definition_with_fields(3)
    policy = PolicyState(
        1,
        (
            Permission("$admin.crm", "read", "all"),
            Permission(definition.key, "*", "all"),
        ),
    )
    acl = merge_effective_acl(policy, (definition,))
    fields = tuple(replace(f, api_read=False) for f in definition.fields)
    current = replace(definition, fields=fields)
    assert merge_effective_acl(policy, (current,)) is acl
    assert compile_access_plan(acl, (current,)).objects[
        current.key
    ].read.allowed_ids() == {
        field.id for field in readable_fields(current) if field.storage == "envelope"
    }


def test_cache_is_bounded_and_large_domains_bypass_retention() -> None:
    definition = definition_with_fields(2)
    policy = PolicyState(
        1,
        (
            Permission("$admin.crm", "read", "all"),
            Permission(definition.key, "read", "all"),
        ),
    )
    first = merge_effective_acl(policy, (definition,))
    for revision in range(2, 35):
        merge_effective_acl(replace(policy, revision=revision), (definition,))
    assert merge_effective_acl(policy, (definition,)) is not first
    large = definition_with_fields(4097)
    uncached = merge_effective_acl(policy, (large,))
    assert merge_effective_acl(policy, (large,)) is not uncached
    assert len(uncached.objects[large.key].read_fields) == len(readable_fields(large))
