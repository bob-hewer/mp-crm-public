"""Pure RBAC decisions and HTTP contracts; no database is substituted for SQL tests."""

from dataclasses import replace
from datetime import UTC, datetime
from typing import cast
from uuid import uuid4

import pytest
from pydantic import ValidationError

from mp_crm.api.access_schemas import PermissionModel, QueryRequest
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError, AccessValidationError
from mp_crm.core.access.models import (
    Permission,
    PermissionAction,
    PermissionScope,
)
from mp_crm.core.access.validation import canonical_rules, validate_rule
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from mp_crm.records.filters import parse_filters
from mp_crm.records.models import ObjectDefinition, RecordResult
from tests.workspace_access_support import crm_policy


def _definition() -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "ExampleDocument",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "secret": {"type": "short_text"},
            },
        }
    )


def _rule(
    action: str = "read", scope: str = "all", field: str | None = None
) -> Permission:
    return Permission(
        "ExampleDocument",
        cast("PermissionAction", action),
        cast("PermissionScope", scope),
        field,
    )


def _decision(*rules: Permission, administrator: bool = False) -> RecordDecision:
    return RecordDecision(_definition(), crm_policy(1, rules), administrator)


def test_missing_object_grant_is_denied_and_admin_is_explicit() -> None:
    assert not _decision().allows("read")
    assert _decision(administrator=True).allows("read")
    assert not _decision(_rule("update")).allows("read")
    with pytest.raises(AccessDeniedError):
        _decision().require("read")


def test_any_explicit_object_grant_wins() -> None:
    for rules in ((_rule(), _rule(scope="denied")), (_rule(scope="denied"), _rule())):
        assert _decision(*rules).allows("read")
    assert _decision(_rule(), _rule()).allows("read")


def test_field_grants_union_without_granting_object_access() -> None:
    assert _decision(_rule()).field_readable("secret")
    assert not _decision(_rule(field="secret")).field_readable("secret")
    decision = _decision(
        _rule(), _rule(field="secret"), _rule(scope="denied", field="secret")
    )
    assert decision.field_readable("name")
    assert decision.field_readable("secret")


def test_redaction_preserves_nulls_and_does_not_mutate_internal_record() -> None:
    decision = _decision(_rule(), _rule(scope="denied", field="secret"))
    now = datetime.now(UTC)
    record = RecordResult(
        "ExampleDocument",
        uuid4(),
        1,
        now,
        now,
        None,
        {"name": "Visible", "secret": None},
    )
    projected = decision.public_record(record)
    assert projected.values == {"name": "Visible"}
    assert record.values == {"name": "Visible", "secret": None}
    assert projected.id == record.id
    assert projected.version == record.version


def test_query_and_count_may_not_probe_hidden_fields() -> None:
    decision = _decision(_rule(), _rule(scope="denied", field="secret"))
    cases: list[dict[str, object]] = [
        {"field": "secret", "op": "eq", "value": "probe"},
        {"field": "secret", "op": "in", "value": []},
        {"field": "secret", "op": "is_null"},
    ]
    for case in cases:
        with pytest.raises(AccessDeniedError):
            decision.validate_query(parse_filters([case], decision.definition), None)
    with pytest.raises(AccessDeniedError):
        decision.validate_query((), "secret")
    decision.validate_query((), "name")


def test_field_write_deny_does_not_remove_read_or_allow_mixed_patch() -> None:
    decision = _decision(_rule(), _rule("update"), _rule("update", "denied", "secret"))
    assert decision.field_readable("secret")
    with pytest.raises(AccessDeniedError):
        decision.validate_values({"name": "Allowed", "secret": "Forbidden"}, "update")
    decision.validate_values({"name": "Allowed"}, "update")


def test_hidden_field_is_not_blind_writable() -> None:
    decision = _decision(
        _rule(), _rule("update"), _rule(scope="denied", field="secret")
    )
    with pytest.raises(AccessDeniedError):
        decision.validate_values({"secret": "not permitted"}, "update")


def test_unmapped_scopes_and_system_mutation_grants_fail_closed() -> None:
    for scope in ("own", "group", "unknown"):
        with pytest.raises(AccessValidationError):
            validate_rule(_rule(scope=scope), _definition())
        assert not _decision(_rule(scope=scope)).allows("read")
    with pytest.raises(AccessValidationError):
        validate_rule(_rule("create"), replace(_definition(), persistence="system"))
    with pytest.raises(RecordError):
        validate_rule(_rule(field="missing"), _definition())


def test_duplicate_rules_are_rejected_before_replacement() -> None:
    with pytest.raises(AccessValidationError):
        canonical_rules((_rule(), _rule(scope="denied")))
    assert canonical_rules((_rule("update"), _rule())) == (_rule(), _rule("update"))


def test_http_rules_accept_row_scopes_but_reject_impersonation() -> None:
    for scope in ("own", "group"):
        rule = PermissionModel.model_validate(
            {"objectKey": "ExampleDocument", "action": "read", "scope": scope}
        )
        assert rule.scope == scope
    for extra in ({"scope": "unknown"}, {"actorId": str(uuid4())}):
        with pytest.raises(ValidationError):
            PermissionModel.model_validate(
                {
                    "objectKey": "ExampleDocument",
                    "action": "read",
                    "scope": "all",
                    **extra,
                }
            )
    with pytest.raises(ValidationError):
        QueryRequest.model_validate({"limit": True})
    with pytest.raises(ValidationError):
        QueryRequest.model_validate({"rawSql": "SELECT *"})


def test_role_field_inheritance_is_resolved_before_union() -> None:
    restricted = (_rule(), _rule(scope="denied", field="secret"))
    inherited = (_rule(),)
    decision = RecordDecision(
        _definition(),
        crm_policy(1, (*restricted, *inherited), (restricted, inherited)),
    )
    assert decision.field_readable("secret")
    assert not replace(
        decision, policy=crm_policy(1, restricted, (restricted,))
    ).field_readable("secret")


def test_field_edit_permission_applies_to_creation_update_and_clear() -> None:
    allowed = _decision(_rule(), _rule("create"), _rule("update"))
    assert allowed.field_writable("secret", "create")
    for value in (None, "", list[str](), tuple[str, ...](), "changed"):
        allowed.validate_values({"secret": value}, "update")
    denied = _decision(
        _rule(), _rule("create"), _rule("update"), _rule("update", "denied", "secret")
    )
    assert not denied.field_writable("secret", "create")
    for action in ("create", "update"):
        with pytest.raises(AccessDeniedError):
            denied.validate_values({"secret": None}, action)
    for obsolete in ("create", "delete", "write"):
        with pytest.raises(AccessValidationError):
            validate_rule(_rule(obsolete, field="secret"), _definition())


@pytest.mark.parametrize(
    "field_type", ["attachments", "string_array", "multi_enum", "multi_url"]
)
@pytest.mark.parametrize("value", [None, "", [], ()])
def test_collection_clearing_is_ordinary_edit(field_type: str, value: object) -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "ExampleDocument",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "secret": {
                    "type": field_type,
                    "config": {"options": ["keep"]}
                    if field_type == "multi_enum"
                    else {},
                },
            },
        }
    )
    allowed = replace(_decision(_rule(), _rule("update")), definition=definition)
    allowed.validate_values({"secret": value}, "update")
    denied = replace(
        _decision(_rule(), _rule("update"), _rule("update", "denied", "secret")),
        definition=definition,
    )
    with pytest.raises(AccessDeniedError):
        denied.validate_values({"secret": value}, "update")
