"""Check restored role grants against the definitions that will receive them."""

from collections.abc import Mapping
from typing import cast

from mp_crm.core.access.models import Permission, PermissionAction, PermissionScope
from mp_crm.core.access.validation import validate_rule
from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.orm.configuration.backup_records import Row
from mp_crm.records.models import ObjectDefinition


def validate_backup_permissions(
    rows: Mapping[str, Row], definitions: tuple[ObjectDefinition, ...]
) -> None:
    by_key = {definition.key: definition for definition in definitions}
    for token, row in rows.items():
        if not token.startswith("access_role_permission/"):
            continue
        object_key = row.get("object_key")
        field_key = row.get("field_key")
        action = row.get("action")
        scope = row.get("scope")
        if not (
            isinstance(object_key, str)
            and isinstance(field_key, str)
            and isinstance(action, str)
            and isinstance(scope, str)
        ):
            msg = "Invalid backup permission rule"
            raise InvalidBackupError(msg)
        # The normal validator checks the action and scope against the object,
        # wildcard or administrative capability selected by the rule.
        rule = Permission(
            object_key,
            cast("PermissionAction", action),
            cast("PermissionScope", scope),
            field_key or None,
        )
        validate_rule(rule, by_key.get(object_key))
