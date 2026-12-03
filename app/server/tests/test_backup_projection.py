from uuid import uuid4

from mp_crm.core.configuration.backup_document_refs import DocumentReferences
from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_projection import (
    DocumentRecordReference,
    DocumentResourceReference,
    Row,
    archived_human_administrators,
    mapped_rows,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.orm.configuration.backup_identity_plan import plan_feed_sequences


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


def test_feed_cursors_preserve_existing_events_and_identical_occurrences() -> None:
    def event(sequence: int, kind: str) -> dict[str, dict[str, object]]:
        return {
            f"mp_record_feed/[{sequence}]": {"sequence": sequence, "event_type": kind}
        }

    local = event(2, "local") | event(7, "shared")
    source = event(5, "shared") | event(2, "shared") | event(3, "new")
    projected = plan_feed_sequences(source, local)
    assert projected == event(7, "shared") | event(8, "new") | event(9, "shared")
    assert plan_feed_sequences(source, local | projected) == projected


def test_supplement_projection_uses_declared_record_slots() -> None:
    shared, local = str(uuid4()), str(uuid4())
    aliases = {shared: local}
    token = f'mp_workflow_version/["{shared}"]'
    version: Row = {"id": shared, "workflow_id": shared}
    assert mapped_rows({token: version}, "workflows", aliases) == {token: version}
    token = f'mp_user_notification/["{shared}"]'
    payload = {"taskId": shared, "note": shared, "nested": {"id": shared}}
    notification: Row = {"id": shared, "recipient": shared, "payload": payload}
    assert mapped_rows({token: notification}, "preferences", aliases) == {
        token: notification
        | {"recipient": local, "payload": payload | {"taskId": local}}
    }


def test_dashboard_layout_and_scoped_preferences_project_declared_references() -> None:
    source, target, board, local_board, preset = (str(uuid4()) for _ in range(5))
    docs = DocumentReferences(
        {source: target, preset: target},
        {board: local_board},
        {("Task", "assignee"): "User"},
    )

    def conditions(value: str) -> list[Row]:
        return [
            {"field": "assignee", "op": "eq", "value": value},
            {"field": "title", "op": "eq", "value": source},
        ]

    def widget(value: str) -> Row:
        return {
            "kind": "analytics",
            "analytics": {
                "objectKey": "Task",
                "filters": conditions(value),
                "presetId": preset,
            },
        }

    def dashboard(value: str) -> Row:
        return {
            "filters": {"Task": conditions(value)},
            "tabs": [{"widgets": [widget(value)]}],
        }

    def preferences(value: str, *, scoped: bool) -> Row:
        view = {"records": {"Task": {"metricPresets": {"overdue": preset}}}}
        if scoped:
            return {
                "scopes": {
                    "dashboard": {"dashboard": dashboard(value)},
                    "objectViews": view,
                }
            }
        return {"dashboard": dashboard(value), **view}

    for scoped in (False, True):
        archived: Row = {
            "values_json": pack_json(preferences(source, scoped=scoped)).decode()
        }
        projected = docs.supplemental("mp_user_preference/[]", archived)
        assert projected == {
            "values_json": pack_json(preferences(target, scoped=scoped)).decode()
        }
        expected_record = DocumentRecordReference("assignee", source, target, "User")
        assert [
            ref for ref in docs.required if isinstance(ref, DocumentRecordReference)
        ] == [expected_record, expected_record]
        assert (
            DocumentResourceReference(
                "analytics.presetId", "mp_filter_preset", preset, "Task"
            )
            in docs.required
        )
        assert (
            DocumentResourceReference(
                "metricPresets.overdue", "mp_filter_preset", preset, "Task"
            )
            in docs.required
        )
        docs.required.clear()

    layout: Row = {
        "entity": "Task",
        "fullLayout": {
            "leftWidgets": [{"kind": "group", "children": [widget(source)]}]
        },
        "taskFieldScopes": {"done": f"board:{board}"},
        "taskListTemplates": {f"list:{source}": []},
    }
    docs.configuration("layout:Task:detail", layout)
    assert layout["fullLayout"] == {
        "leftWidgets": [{"kind": "group", "children": [widget(target)]}]
    }
    assert layout["taskFieldScopes"] == {"done": f"board:{local_board}"}
    assert layout["taskListTemplates"] == {f"list:{target}": []}
    assert (
        DocumentResourceReference(
            "taskFieldScopes.done", "mp_task_board", local_board, None
        )
        in docs.required
    )
