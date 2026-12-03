import pytest

from mp_crm.core.access.errors import AccessValidationError
from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.orm.configuration.backup_permissions import validate_backup_permissions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError


def test_backup_permission_requires_a_field_in_the_resulting_object() -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Project",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        }
    )
    row: dict[str, object] = {
        "object_key": "Project",
        "field_key": "name",
        "action": "read",
        "scope": "all",
    }
    row_key = 'access_role_permission/["role","Project","name","read"]'

    validate_backup_permissions({row_key: row}, (definition,))

    with pytest.raises(AccessValidationError, match="Applied permission object"):
        validate_backup_permissions({row_key: row}, ())
    with pytest.raises(ValueValidationError, match="Unknown field"):
        validate_backup_permissions(
            {row_key: row | {"field_key": "missing"}}, (definition,)
        )


def test_backup_permission_rejects_malformed_rules() -> None:
    with pytest.raises(InvalidBackupError, match="Invalid backup permission"):
        validate_backup_permissions({"access_role_permission/[]": {"action": True}}, ())
