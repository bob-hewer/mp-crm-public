from uuid import uuid4

import pytest

from mp_crm.core.configuration.backup_board_identity import (
    board_assignment_issues,
    plan_board_identities,
    project_board_positions,
    project_board_references,
    project_board_rows,
    project_task_board_refs,
)
from mp_crm.core.configuration.backup_document_refs import DocumentReferences
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.records.task_boards import BoardDraft, TaskBoard


def _board() -> TaskBoard:
    return BoardDraft(
        id=uuid4(), key="planning", name="Planning", allowedTypeIds=("task",)
    ).build()


def _rows(
    board: TaskBoard, owner: str = "Project", position: int = 0
) -> dict[str, Row]:
    return {
        f'mp_task_board/["{board.id}"]': {
            "id": str(board.id),
            "list_id": owner,
            "position": position,
            "definition": board.model_dump(mode="json", by_alias=True),
        }
    }


def _fresh(_kind: str, _identity: str) -> str:
    return str(uuid4())


def test_identical_board_reuses_installed_graph_ids_in_its_own_list() -> None:
    incoming, existing, elsewhere = _board(), _board(), _board()
    before = _rows(incoming)
    identities = plan_board_identities(
        before, _rows(elsewhere, "Order") | _rows(existing, position=5), _fresh
    )
    assert identities[str(incoming.id)] == str(existing.id)
    for left, right in zip(incoming.stages, existing.stages, strict=True):
        assert identities[str(left.id)] == str(right.id)
    for left, right in zip(incoming.transitions, existing.transitions, strict=True):
        assert identities[str(left.id)] == str(right.id)
    assert before == _rows(incoming)


def test_new_board_allocates_graph_ids_even_with_a_duplicate_in_another_list() -> None:
    incoming, elsewhere = _board(), _board()
    allocated: dict[str, str] = {}

    def allocate(kind: str, identity: str) -> str:
        allocated[identity] = kind
        return _fresh(kind, identity)

    identities = plan_board_identities(
        _rows(incoming), _rows(elsewhere, "Order"), allocate
    )
    assert allocated == (
        {str(incoming.id): "task_board"}
        | {str(stage.id): "task_stage" for stage in incoming.stages}
        | {str(edge.id): "task_transition" for edge in incoming.transitions}
    )
    assert identities.keys() == allocated.keys()
    assert identities.keys().isdisjoint(identities.values())


@pytest.mark.parametrize("change", ["name", "stage", "edge", "entry"])
def test_same_list_key_with_different_fields_remains_a_replacement(change: str) -> None:
    incoming, existing = _board(), _board()
    if change == "name":
        incoming = incoming.model_copy(update={"name": "Different"})
    elif change == "stage":
        stage, *other_stages = incoming.stages
        incoming = incoming.model_copy(
            update={
                "stages": (
                    stage.model_copy(update={"label": "Different"}),
                    *other_stages,
                )
            }
        )
    elif change == "edge":
        edge, *other_edges = incoming.transitions
        incoming = incoming.model_copy(
            update={
                "transitions": (
                    edge.model_copy(update={"name": "Different"}),
                    *other_edges,
                )
            }
        )
    elif change == "entry":
        incoming = incoming.model_copy(
            update={
                "entry_stage_ids": (incoming.default_stage_id, incoming.stages[1].id)
            }
        )
    aliases = plan_board_identities(_rows(incoming), _rows(existing), _fresh)
    assert aliases[str(incoming.id)] == str(existing.id)
    assert project_board_rows(_rows(incoming), aliases) != _rows(existing)


def test_different_board_can_be_added_to_a_list_with_the_same_source_position() -> None:
    incoming = _board().model_copy(update={"key": "other"})
    identities = plan_board_identities(_rows(incoming), _rows(_board()), _fresh)
    assert identities[str(incoming.id)] != str(incoming.id)


def test_project_board_rows_remaps_parent_token_and_complete_graph() -> None:
    incoming, existing = _board(), _board()
    another: dict[str, Row] = {"another/[]": {"id": str(incoming.id)}}
    before = _rows(incoming) | another
    aliases = plan_board_identities(before, _rows(existing), _fresh)

    projected = project_board_rows(before, aliases)

    assert projected == _rows(existing) | another
    assert before == _rows(incoming) | another


def test_project_board_positions_keeps_local_order_and_appends_in_source_order() -> (
    None
):
    incoming, existing, extra = _board(), _board(), _board()
    before_match = _board().model_copy(update={"key": "first"})
    after_match = _board().model_copy(update={"key": "last"})
    not_selected = _board().model_copy(update={"key": "local"})
    source_position = 3
    source = (
        _rows(after_match, position=5)
        | _rows(incoming, position=source_position)
        | _rows(before_match)
        | _rows(extra, "Order", position=4)
    )
    installed = _rows(not_selected, position=1) | _rows(existing, position=7)
    aliases = plan_board_identities(source, installed, _fresh)
    projected = project_board_rows(source, aliases)

    ordered = project_board_positions(projected, installed)

    assert {
        row["id"]: row["position"]
        for row in ordered.values()
        if isinstance(row["id"], str)
    } == {
        str(existing.id): 7,
        aliases[str(before_match.id)]: 8,
        aliases[str(after_match.id)]: 9,
        aliases[str(extra.id)]: 4,
    }
    assert projected[f'mp_task_board/["{existing.id}"]']["position"] == source_position
    replay_aliases = plan_board_identities(source, installed | ordered, _fresh)
    assert replay_aliases == aliases


def test_project_board_references_remaps_only_external_reference_fields() -> None:
    owner, target_owner, resource, target_resource, workflow, target_workflow = (
        uuid4() for _ in range(6)
    )
    board = _board()
    stage, *stages = board.stages
    edge, *edges = board.transitions
    stage = stage.model_copy(
        update={
            "workflow_ids": (workflow,),
            "exit_workflow_ids": (workflow,),
            "label": str(workflow),
        }
    )
    edge = edge.model_copy(update={"workflow_ids": (workflow,)})
    board = board.model_copy(
        update={
            "auto_resource_ids": (resource,),
            "stages": (stage, *stages),
            "transitions": (edge, *edges),
        }
    )
    expected = board.model_copy(
        update={
            "auto_resource_ids": (target_resource,),
        }
    )
    before = _rows(board, str(owner))

    assert project_board_references(
        before,
        {
            str(owner): str(target_owner),
            str(resource): str(target_resource),
            str(workflow): str(target_workflow),
            str(board.id): str(uuid4()),
        },
    ) == _rows(expected, str(target_owner))
    assert before == _rows(board, str(owner))


def test_task_predecessor_constraints_follow_board_and_stage_identities() -> None:
    incoming, existing = _board(), _board()
    first, second = incoming.stages[:2]
    rules = {
        "blockCompletion": True,
        "stageRules": [
            {
                "predecessorStageId": str(first.id),
                "successorBoardId": str(incoming.id),
                "allowedStageIds": [str(second.id)],
            }
        ],
    }
    identity = str(uuid4())
    task: Row = {
        "values": {"boardId": str(incoming.id), "stageId": str(first.id)},
        "relations": {"predecessors": [{"transition_rules": rules}]},
    }
    aliases = plan_board_identities(_rows(incoming), _rows(existing), _fresh)
    mapped = project_task_board_refs({identity: task}, aliases)
    assert mapped[identity] == {
        "values": {"boardId": str(existing.id), "stageId": str(existing.stages[0].id)},
        "relations": {
            "predecessors": [
                {
                    "transition_rules": {
                        "blockCompletion": True,
                        "stageRules": [
                            {
                                "predecessorStageId": str(existing.stages[0].id),
                                "successorBoardId": str(existing.id),
                                "allowedStageIds": [str(existing.stages[1].id)],
                            }
                        ],
                    }
                }
            ]
        },
    }
    assert board_assignment_issues(mapped, _rows(existing)) == []
    issues = board_assignment_issues(mapped, _rows(incoming))
    assert {issue["field"] for issue in issues} == {
        "boardId",
        "predecessorStageId",
        "successorBoardId",
    }


def test_board_documents_remap_relation_effects_and_filter_values_only() -> None:
    old, new = str(uuid4()), str(uuid4())
    source: Row = {
        "definition": {
            "stages": [
                {
                    "label": old,
                    "effects": [
                        {"field": "assignee", "kind": "set", "value": old},
                        {"field": "name", "kind": "set", "value": old},
                    ],
                    "conditions": [{"field": "assignee", "op": "eq", "value": old}],
                }
            ]
        }
    }
    projected = DocumentReferences({old: new}, {}, {("Task", "assignee"): "User"})
    result = projected.supplemental("mp_task_board/[]", source)
    assert result == {
        "definition": {
            "stages": [
                {
                    "label": old,
                    "effects": [
                        {"field": "assignee", "kind": "set", "value": new},
                        {"field": "name", "kind": "set", "value": old},
                    ],
                    "conditions": [{"field": "assignee", "op": "eq", "value": new}],
                }
            ]
        }
    }
    assert projected.required == [("assignee", old, new, "User")] * 2
    assert source != result
