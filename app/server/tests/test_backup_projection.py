from uuid import uuid4

from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_projection import (
    Row,
    archived_human_administrators,
    mapped_rows,
)
from mp_crm.core.configuration.backup_resources import pack_json


def test_archived_administrators_are_identified_by_account_type_and_flag() -> None:
    human, service, member = (str(uuid4()) for _ in range(3))
    archived: dict[str, Row] = {
        human: {
            "values": {"isSystemAdministrator": True, "email": "archived@example.test"}
        },
        service: {"values": {"isSystemAdministrator": True, "accountType": "system"}},
        member: {"values": {"isSystemAdministrator": False, "accountType": "human"}},
    }
    assert archived_human_administrators(archived) == {human}


def test_administrator_collapse_coalesces_shared_access_bindings() -> None:
    first, second, current, role = (str(uuid4()) for _ in range(4))
    archived: dict[str, Row] = {
        f'access_user_role/["{source}","{role}"]': {
            "source_id": source,
            "target_id": role,
        }
        for source in (first, second)
    }
    assert mapped_rows(archived, "access", {first: current, second: current}) == {
        f'access_user_role/["{current}","{role}"]': {
            "source_id": current,
            "target_id": role,
        }
    }


def test_record_links_to_previous_administrators_resolve_to_one_current_admin() -> None:
    first, second, current, record = (str(uuid4()) for _ in range(4))
    archived: dict[str, Row] = {
        record: {
            "identity": {"id": record, "created_by_user_id": first},
            "values": {"record_id": record},
            "relations": {
                "owners": [
                    {"source_id": record, "target_id": owner}
                    for owner in (first, second)
                ],
            },
        }
    }

    assert mapped_rows(
        archived, "records:Project", {first: current, second: current}
    ) == {
        record: {
            "identity": {"id": record, "created_by_user_id": current},
            "values": {"record_id": record},
            "relations": {"owners": [{"source_id": record, "target_id": current}]},
        },
    }


def test_preference_conflicts_describe_changes_inside_archive_scopes() -> None:
    key = f'mp_user_preference/["{uuid4()}"]'
    base: Row = {"version": 1, "updated_at": "2026-01-01T10:00:00+00:00"}
    existing: dict[str, Row] = {
        key: base | {"values_json": '{"scopes":{"global":{"theme":"light"}}}'}
    }
    incoming: dict[str, Row] = {
        key: base
        | {"values_json": '{"scopes":{"global":{"theme":"dark","cardWidths":{}}}}'}
    }
    plan = RestorePlan({})
    plan.add_rows("preferences", incoming, existing, {}, None)
    assert plan.conflicts[0]["fields"] == ["cardWidths", "theme"]


def test_identical_instance_settings_can_only_be_replaced_with_approval() -> None:
    settings = pack_json({"theme": "dark"})
    preview = RestorePlan({})
    preview.add_schema("instancePreferences", settings, settings)
    assert preview.schema == {}
    (conflict,) = preview.conflicts
    applied = RestorePlan({str(conflict["token"]): str(conflict["revision"])})
    applied.add_schema("instancePreferences", settings, settings)
    assert applied.schema["instancePreferences"] == settings


def test_duplicate_record_requires_approval_even_for_identical_payloads() -> None:
    identity = str(uuid4())
    row: Row = {
        "identity": {"id": identity},
        "values": {"record_id": identity, "name": "Planning"},
        "relations": {},
    }
    rows = {identity: row}
    plan = RestorePlan({}, duplicates={identity})
    plan.add_rows("records:Task", rows, rows, {}, None, "name")
    (conflict,) = plan.conflicts
    assert conflict["duplicate"] is True
    assert plan.records["Task"] == {}
