from uuid import uuid4

import pytest

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.core.configuration.backup_task_owners import resolve_task_owners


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
    with pytest.raises(InvalidBackupError, match="does not match its owner"):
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
    with pytest.raises(InvalidBackupError, match="conflicting CRM task owner"):
        resolve_task_owners(
            {"settings": _lists(owner), "collaboration": collaboration}, {}
        )
