"""Validate the supported authorization language before touching stored grants."""

from collections.abc import Iterable
from typing import NoReturn

from mp_crm.core.access.administration import CAPABILITIES, CAPABILITY_ACTIONS
from mp_crm.core.access.errors import AccessValidationError
from mp_crm.core.access.models import Permission
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.models import ObjectDefinition

MAX_RULES = 16384
_OBJECT_ACTIONS = frozenset(
    {
        "read",
        "create",
        "update",
        "archive",
        "restore",
        "delete",
        "relate",
        "assign",
        "read_feed",
        "comment",
        "attach",
        "*",
    }
)
_FIELD_ACTIONS = frozenset({"read", "update"})


def invalid(message: str) -> NoReturn:
    raise AccessValidationError(message)


def validate_revision(revision: int) -> None:
    if type(revision) is not int or revision < 1:
        invalid("expectedPolicyRevision must be a positive integer")


def _validate_row_scope(rule: Permission, definition: ObjectDefinition) -> None:
    if rule.scope in {"own", "group"}:
        if rule.field_key is not None or rule.action == "assign":
            invalid("Field and assign rules support only all/denied")
        if rule.scope == "own" and definition.owner_field is None:
            invalid("own scope requires an ownerField relation")
        if rule.scope == "group" and definition.group_field is None:
            invalid("group scope requires a groupField relation")


def validate_rule(rule: Permission, definition: ObjectDefinition | None) -> None:
    if rule.object_key.startswith("$admin."):
        _validate_capability(rule)
        return
    if rule.object_key == "*":
        _validate_wildcard(rule)
        return
    if definition is None:
        invalid("Applied permission object is missing")
    if definition.persistence != "physical" and not (
        rule.action == "read" and rule.scope in {"all", "denied"}
    ):
        invalid(
            "System reference permissions are read-only; mutations use domain commands"
        )
    if rule.object_key != definition.key:
        invalid("Permission object does not match the applied definition")
    if rule.scope not in {"all", "denied", "own", "group"}:
        invalid("Unsupported permission scope")
    _validate_row_scope(rule, definition)
    if rule.field_key is None:
        if rule.action not in _OBJECT_ACTIONS:
            invalid("Unsupported object permission action")
        return
    if rule.action not in _FIELD_ACTIONS:
        invalid("Unsupported field permission action")
    readable_field(definition, rule.field_key)


def _validate_wildcard(rule: Permission) -> None:
    if rule.field_key is not None or rule.scope not in {"all", "denied"}:
        invalid("Wildcard object permissions are object-level all/denied rules")
    if rule.action not in _OBJECT_ACTIONS:
        invalid("Unsupported wildcard permission action")


def canonical_rules(rules: Iterable[object]) -> tuple[Permission, ...]:
    items = tuple(rules)
    if len(items) > MAX_RULES:
        invalid("A role may contain at most 16384 permission rules")
    seen: set[tuple[str, str | None, str]] = set()
    validated: list[Permission] = []
    for rule in items:
        if not isinstance(rule, Permission):
            invalid("Permission must be a typed rule")
        key = (rule.object_key, rule.field_key, rule.action)
        if key in seen:
            invalid("Duplicate permission for the same object, field and action")
        seen.add(key)
        validated.append(rule)
    return tuple(
        sorted(
            validated,
            key=lambda rule: (
                rule.object_key,
                rule.field_key or "",
                rule.action,
                rule.scope,
            ),
        )
    )


def _validate_capability(rule: Permission) -> None:
    if (
        rule.object_key.removeprefix("$admin.") not in CAPABILITIES
        or rule.field_key is not None
        or rule.scope not in {"all", "denied"}
        or rule.action
        not in CAPABILITY_ACTIONS.get(rule.object_key.removeprefix("$admin."), ())
    ):
        invalid("Unsupported administration permission")
