from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID

import pytest

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_board_identity import TaskGraphReferences
from mp_crm.core.configuration.backup_record_identity import plan_record_identities

if TYPE_CHECKING:
    from mp_crm.core.configuration.backup_projection import Row


def _id(number: int) -> str:
    return str(UUID(int=number))


def _record(
    identity: int,
    name: object,
    *targets: int,
    target_object: str = "Item",
) -> Row:
    key = _id(identity)
    return {
        "identity": {"id": key, "version": identity},
        "values": {"record_id": key, "name": name},
        "relations": {
            "links": [
                {
                    "source_id": key,
                    "target_id": _id(target),
                    "target_object_id": target_object,
                }
                for target in targets
            ]
        },
    }


def _group(*records: tuple[int, Row]) -> dict[str, dict[str, Row]]:
    return {"Item": {_id(identity): record for identity, record in records}}


def _allocate(_key: str, source: str) -> str:
    return _id(UUID(source).int + 100)


def test_record_identity_follows_exact_values_and_remapped_relations() -> None:
    incoming = _group(
        (1, _record(1, "same parent", 2)),
        (2, _record(2, "child")),
        (3, _record(3, _id(2))),
        (4, _record(4, name=True)),
    )
    installed = _group(
        (10, _record(10, "same parent", 20)),
        (11, _record(11, "same parent", 21)),
        (20, _record(20, "different child")),
        (21, _record(21, "child")),
        (30, _record(30, _id(21))),
        (40, _record(40, 1)),
    )

    assert plan_record_identities(incoming, installed, {}, _allocate) == {
        _id(1): _id(11),
        _id(2): _id(21),
        _id(3): _id(103),
        _id(4): _id(104),
    }
    assert incoming["Item"][_id(3)]["values"] == {"record_id": _id(3), "name": _id(2)}


def test_record_identity_matches_cycles_without_collapsing_distinct_vertices() -> None:
    incoming = _group((1, _record(1, "link", 2)), (2, _record(2, "link", 1)))
    installed = _group(
        (10, _record(10, "link", 10)),
        (11, _record(11, "link", 12)),
        (12, _record(12, "link", 11)),
    )
    assert plan_record_identities(incoming, installed, {}, _allocate) == {
        _id(1): _id(11),
        _id(2): _id(12),
    }
    assert plan_record_identities(
        incoming, _group((10, _record(10, "link", 10))), {}, _allocate
    ) == {_id(1): _id(101), _id(2): _id(102)}


def test_record_identity_compares_unordered_relation_sets_and_target_type() -> None:
    incoming = _group((1, _record(1, "owner", 2, 3)))
    installed = _group(
        (10, _record(10, "owner", 30, 20, target_object="Other")),
        (11, _record(11, "owner", 30, 20)),
    )
    fixed = {_id(2): _id(20), _id(3): _id(30)}

    assert plan_record_identities(incoming, installed, fixed, _allocate) == fixed | {
        _id(1): _id(11)
    }
    assert plan_record_identities(incoming, installed, {}, _allocate) == {
        _id(1): _id(101)
    }


def test_record_identity_does_not_assign_a_fixed_seed_to_an_unrelated_record() -> None:
    incoming = _group((1, _record(1, "seed")), (2, _record(2, "seed")))
    fixed = {_id(3): _id(10)}
    installed = _group((10, _record(10, "seed")), (11, _record(11, "seed")))

    assert plan_record_identities(incoming, installed, fixed, _allocate) == fixed | {
        _id(1): _id(11),
        _id(2): _id(102),
    }


def test_record_identity_rejects_an_allocator_collision() -> None:
    with pytest.raises(InvalidBackupError, match="fresh backup record identity"):
        plan_record_identities(
            _group((1, _record(1, "source"))),
            _group((2, _record(2, "already installed"))),
            {},
            lambda _key, _source: _id(2),
        )


def test_record_identity_backtracks_when_one_unordered_edge_pair_does_not_match() -> (
    None
):
    incoming = _group(
        (1, _record(1, "root", 2, 3)),
        (2, _record(2, "branch", 4)),
        (3, _record(3, "branch", 5)),
    )
    installed = _group(
        (10, _record(10, "root", 20, 30)),
        (20, _record(20, "branch", 40)),
        (30, _record(30, "branch", 50)),
    )
    fixed = {_id(4): _id(40), _id(5): _id(50)}
    assert plan_record_identities(incoming, installed, fixed, _allocate) == fixed | {
        _id(1): _id(10),
        _id(2): _id(20),
        _id(3): _id(30),
    }


def test_record_identity_rejects_malformed_source_relation_uuid() -> None:
    row = _record(1, "root")
    row["relations"] = {"links": [{"source_id": _id(1), "target_id": "invalid"}]}
    with pytest.raises(
        InvalidBackupError, match="Invalid backup record or relation target ID"
    ):
        plan_record_identities(_group((1, row)), {}, {}, _allocate)


def test_task_and_board_owner_cycle_is_matched_with_local_stage_ids() -> None:
    def installation(
        base: int,
    ) -> tuple[dict[str, dict[str, Row]], TaskGraphReferences]:
        task, owner, board, stage, predecessor = map(_id, range(base, base + 5))
        task_values: Row = {"record_id": task, "boardId": board, "stageId": stage}
        task_row: Row = {
            "identity": {"id": task},
            "values": task_values,
            "relations": {
                "predecessors": [
                    {
                        "source_id": task,
                        "target_id": predecessor,
                        "transition_rules": {
                            "stageRules": [
                                {
                                    "predecessorStageId": stage,
                                    "successorBoardId": board,
                                    "allowedStageIds": [stage],
                                }
                            ]
                        },
                    }
                ]
            },
        }
        owner_row: Row = {
            "identity": {"id": owner},
            "values": {"record_id": owner, "name": "Same"},
            "relations": {"featuredTask": [{"source_id": owner, "target_id": task}]},
        }
        return (
            {
                "Task": {task: task_row, predecessor: _record(base + 4, "Before")},
                "TaskList": {owner: owner_row},
            },
            TaskGraphReferences(
                {board: (owner, "planning")}, {stage: (board, "start")}, {}
            ),
        )

    source, source_graph = installation(1)
    target, target_graph = installation(10)
    aliases = plan_record_identities(
        source,
        target,
        {},
        _allocate,
        source_tasks=source_graph,
        installed_tasks=target_graph,
    )
    assert aliases == {_id(1): _id(10), _id(2): _id(11), _id(5): _id(14)}


def test_root_identity_follows_owner_even_when_owner_links_back_to_changed_task() -> (
    None
):
    def installation(owner: int, root: int, label: str) -> dict[str, dict[str, Row]]:
        return {
            "Project": {_id(owner): _record(owner, "Same", root, target_object="Task")},
            "Task": {_id(root): _record(root, label, owner, target_object="Project")},
        }

    assert plan_record_identities(
        installation(1, 2, "Old root"),
        installation(11, 12, "Edited root"),
        {},
        _allocate,
        source_tasks=TaskGraphReferences({}, {}, {_id(2): _id(1)}),
        installed_tasks=TaskGraphReferences({}, {}, {_id(12): _id(11)}),
    ) == {_id(1): _id(11), _id(2): _id(12)}
