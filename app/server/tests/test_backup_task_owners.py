from uuid import uuid4

import pytest

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.core.configuration.backup_task_owners import (
    resolve_task_owners,
    root_binding_issues,
)


def _lists(*owners: str) -> dict[str, Row]:
    return {
        f'mp_task_board_list/["{owner}"]': {"list_id": owner, "crm_owner": owner}
        for owner in owners
    }


def test_only_known_uuid_references_are_replaced() -> None:
    known, unknown = str(uuid4()), str(uuid4())
    settings = _lists(known, unknown, "Portable")
    plan = resolve_task_owners({"settings": settings}, {known: "Existing"})
    assert plan.normalize(settings) == _lists("Existing", unknown, "Portable")


def test_automatic_owner_resolution_keeps_stable_keys_in_current_archives() -> None:
    settings = _lists("Contact", "Project")
    assert (
        resolve_task_owners({"settings": settings}, {}).normalize(settings) == settings
    )


def test_task_owner_mapping_cannot_hide_a_damaged_parent_identity() -> None:
    crm_owner, list_id = str(uuid4()), str(uuid4())
    settings = _lists(crm_owner)
    settings[f'mp_task_board_list/["{crm_owner}"]']["list_id"] = list_id
    plan = resolve_task_owners({"settings": settings}, {crm_owner: "Destination"})
    with pytest.raises(
        InvalidBackupError, match="Archive dependencies cannot be resolved"
    ):
        plan.normalize(settings)


def _root_location(owner: str, object_key: str) -> dict[str, Row]:
    task, record = str(uuid4()), str(uuid4())
    return {
        f'mp_crm_task_root/["{record}"]': {
            "record_id": record,
            "task_id": task,
            "object_key": object_key,
        },
        f'mp_task_list_location/["{task}"]': {
            "task_id": task,
            "kind": "crm",
            "crm_id": owner,
        },
    }


def test_source_root_graph_resolves_all_boards_without_user_choices() -> None:
    project, order = str(uuid4()), str(uuid4())
    first, second, third = (f'mp_task_board/["{uuid4()}"]' for _ in range(3))
    boards: dict[str, Row] = {
        first: {"list_id": project},
        second: {"list_id": project},
        third: {"list_id": order},
    }
    settings = _lists(project, order) | boards
    collaboration = _root_location(project, "Project") | _root_location(order, "Order")
    plan = resolve_task_owners(
        {"settings": settings, "collaboration": collaboration}, {}
    )
    assert plan.normalize(settings) == _lists("Project", "Order") | {
        first: {"list_id": "Project"},
        second: {"list_id": "Project"},
        third: {"list_id": "Order"},
    }
    assert {
        row["crm_id"]
        for token, row in plan.normalize(collaboration).items()
        if token.startswith("mp_task_list_location/")
    } == {"Project", "Order"}


def test_conflicting_root_graph_owner_is_rejected() -> None:
    owner = str(uuid4())
    collaboration = _root_location(owner, "Project") | _root_location(owner, "Order")
    with pytest.raises(
        InvalidBackupError, match="Archive dependencies cannot be resolved"
    ):
        resolve_task_owners(
            {"settings": _lists(owner), "collaboration": collaboration}, {}
        )


def test_legacy_location_of_root_child_requires_both_parent_and_typed_context() -> None:
    owner, root, record, child = (str(uuid4()) for _ in range(4))
    settings = _lists(owner)
    collaboration: dict[str, Row] = {
        f'mp_crm_task_root/["{record}"]': {
            "record_id": record,
            "task_id": root,
            "object_key": "Project",
        },
        f'mp_task_list_location/["{child}"]': {
            "task_id": child,
            "kind": "crm",
            "crm_id": owner,
        },
    }
    context = {"source_id": child, "target_object_id": "Project", "target_id": record}
    archive = {"settings": settings, "collaboration": collaboration}
    for parent, target, resolved in [
        (root, record, True),
        (str(uuid4()), record, False),
        (root, str(uuid4()), False),
    ]:
        task: Row = {
            "identity": {"id": child},
            "relations": {
                "parent": [{"source_id": child, "target_id": parent}],
                "contexts": [context | {"target_id": target}],
            },
        }
        plan = resolve_task_owners(archive | {"records:Task": {child: task}}, {})
        assert plan.normalize(settings) == (_lists("Project") if resolved else settings)


def test_root_record_and_registration_are_indivisible_even_for_partial_imports() -> (
    None
):
    owner, root = str(uuid4()), str(uuid4())
    table: dict[str, Row] = {
        f'mp_crm_task_root/["{owner}"]': {
            "object_key": "Project",
            "record_id": owner,
            "task_id": root,
        }
    }
    task: Row = {
        "values": {"isCrmRoot": True},
        "relations": {
            "contexts": [{"target_object_id": "Project", "target_id": owner}],
        },
    }
    assert root_binding_issues({root: task}, {}, table) == []
    assert root_binding_issues({root: task}, table, {}) == []
    assert [issue["field"] for issue in root_binding_issues({root: task}, {}, {})] == [
        "isCrmRoot"
    ]
    changed: Row = task | {"relations": {"contexts": list[Row]()}}
    assert [
        issue["field"] for issue in root_binding_issues({root: changed}, table, {})
    ] == ["contexts"]
