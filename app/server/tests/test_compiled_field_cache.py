"""Compiled field templates reuse immutable grants and rebind current metadata."""

from dataclasses import replace
from typing import cast
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.calculations.specs import CalculationSpec
from mp_crm.core.access.access_plan import compile_access_plan
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.models import Permission
from tests.test_effective_acl_cache import definition_with_fields
from tests.workspace_access_support import crm_policy


def test_equal_inputs_reuse_fields_but_not_metadata_or_actor() -> None:
    definition = definition_with_fields(100)
    policy = crm_policy(1, (Permission(definition.key, "*", "all"),))
    acl = merge_effective_acl(policy, (definition,))
    first = compile_access_plan(acl, (definition,), actor_id=uuid4())
    current = replace(definition, fields=tuple(replace(f) for f in definition.fields))
    with patch(
        "mp_crm.core.access.access_plan.compile_fields", side_effect=AssertionError
    ):
        second = compile_access_plan(
            acl, (current,), actor_id=uuid4(), groups=(uuid4(),)
        )
    before, after = first.objects[definition.key], second.objects[current.key]
    assert after.read is before.read
    assert after.edit is before.edit
    assert after.fields is before.fields
    assert after.definition is current
    assert after.field_definitions["name"] is current.field("name")
    assert after.field_definitions["name"] is not definition.field("name")
    assert second.actor_id != first.actor_id
    assert second.groups != first.groups
    assert after.row_visibility is not before.row_visibility


@pytest.mark.parametrize(
    "change",
    ["identity", "archive", "read", "write", "editability", "grant", "computed"],
)
def test_current_domain_and_grants_change_compiled_result(change: str) -> None:
    definition = definition_with_fields(3)
    policy = crm_policy(1, (Permission(definition.key, "*", "all"),))
    first = compile_access_plan(
        merge_effective_acl(policy, (definition,)), (definition,)
    )
    field = definition.field("field1")
    if change == "identity":
        field = replace(field, id=uuid4())
    elif change == "archive":
        field = replace(field, archived=True)
    elif change == "read":
        field = replace(field, api_read=False)
    elif change == "write":
        field = replace(field, api_write=False)
    elif change == "editability":
        field = replace(field, editability="read_only_after_create")
    elif change == "computed":
        field = replace(field, calculation=CalculationSpec("formula", expression="1"))
    else:
        policy = crm_policy(1, (Permission(definition.key, "read", "all"),))
    current = replace(
        definition,
        fields=tuple(field if f.key == field.key else f for f in definition.fields),
    )
    after = compile_access_plan(
        merge_effective_acl(policy, (current,)), (current,)
    ).objects[current.key]
    before = first.objects[definition.key]
    assert after.edit is not before.edit
    if change == "identity":
        assert field.id in after.edit.allowed_ids()
        assert definition.field("field1").id not in after.edit.allowed_ids()
    else:
        assert field.id not in after.edit.allowed_ids()
    if change == "editability":
        assert field.id in after.initial_values.allowed_ids()
        assert field.id in after.inverse_edit.allowed_ids()


def test_large_domains_bypass_cache() -> None:
    definition = definition_with_fields(4097)
    policy = crm_policy(1, (Permission(definition.key, "*", "all"),))
    acl = merge_effective_acl(policy, (definition,))
    first = compile_access_plan(acl, (definition,)).objects[definition.key]
    second = compile_access_plan(acl, (definition,)).objects[definition.key]
    assert first.read == second.read
    assert first.read is not second.read


def test_cached_members_are_immutable_and_eviction_recompiles_equivalently() -> None:
    definition = definition_with_fields(3)
    policy = crm_policy(1, (Permission(definition.key, "*", "all"),))
    acl = merge_effective_acl(policy, (definition,))
    first = compile_access_plan(acl, (definition,)).objects[definition.key]
    with pytest.raises(TypeError):
        cast("dict[str, object]", first.fields)["name"] = uuid4()
    for _ in range(65):
        other = definition_with_fields(3)
        compile_access_plan(merge_effective_acl(policy, (other,)), (other,))
    after = compile_access_plan(acl, (definition,)).objects[definition.key]
    assert after.read == first.read
    assert after.read is not first.read
