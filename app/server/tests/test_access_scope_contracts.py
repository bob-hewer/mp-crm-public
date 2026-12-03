"""Keep system-reference reads separate from IAM mutations and create grants."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.access.errors import AccessValidationError
from mp_crm.core.access.models import Permission
from mp_crm.core.access.validation import validate_rule
from mp_crm.records.models import FieldDefinition, ObjectDefinition

if TYPE_CHECKING:
    from mp_crm.core.access.models import PermissionAction, PermissionScope


def _definition(*, system: bool) -> ObjectDefinition:
    return ObjectDefinition(
        uuid4(),
        "User" if system else "Task",
        "name",
        (
            FieldDefinition(
                uuid4(),
                "name",
                "short_text",
                required=False,
                has_default=False,
                default=None,
            ),
        ),
        "{}",
        persistence="system" if system else "physical",
        owner_field=None if system else "owner",
        group_field=None if system else "group",
    )


def test_explicit_system_reference_reads_are_valid_rules() -> None:
    definition = _definition(system=True)
    scopes: tuple[PermissionScope, ...] = ("all", "denied")
    for scope in scopes:
        validate_rule(Permission("User", "read", scope), definition)


@pytest.mark.parametrize(
    "action", ["create", "update", "archive", "restore", "relate", "assign"]
)
def test_system_mutation_rule_cannot_delegate_iam_administration(
    action: PermissionAction,
) -> None:
    with pytest.raises(AccessValidationError):
        validate_rule(Permission("User", action, "all"), _definition(system=True))


@pytest.mark.parametrize("scope", ["own", "group"])
@pytest.mark.parametrize("action", ["assign"])
def test_assignment_is_a_binary_capability(
    action: PermissionAction,
    scope: PermissionScope,
) -> None:
    with pytest.raises(AccessValidationError):
        validate_rule(Permission("Task", action, scope), _definition(system=False))


def test_wildcard_object_and_action_are_valid_global_record_grants() -> None:
    definition = _definition(system=False)
    validate_rule(Permission("*", "read", "all"), definition)
    validate_rule(Permission("Task", "*", "all"), definition)
    validate_rule(Permission("*", "*", "denied"), definition)


@pytest.mark.parametrize("scope", ["own", "group"])
def test_create_supports_record_scopes(scope: PermissionScope) -> None:
    validate_rule(Permission("Task", "create", scope), _definition(system=False))


@pytest.mark.parametrize(
    ("capability", "action"),
    [
        ("settings", "create"),
        ("audit", "update"),
        ("users", "delete"),
        ("triggers", "read"),
    ],
)
def test_unused_administration_operations_are_rejected(
    capability: str, action: PermissionAction
) -> None:
    with pytest.raises(AccessValidationError):
        validate_rule(Permission(f"$admin.{capability}", action, "all"), None)
