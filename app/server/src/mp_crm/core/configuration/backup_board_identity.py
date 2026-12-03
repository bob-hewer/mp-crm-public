"""Plan portable board and graph identities within their resolved lists."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, cast
from uuid import UUID

from pydantic import ValidationError

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.task_boards import TaskBoard

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from mp_crm.core.configuration.backup_projection import Row


@dataclass(frozen=True)
class _Board:
    owner: str
    position: int
    definition: TaskBoard

    @property
    def key(self) -> tuple[str, str]:
        return self.owner, self.definition.key

    def stage_keys(self) -> dict[UUID, str]:
        return {stage.id: stage.key for stage in self.definition.stages}

    def semantic_document(self) -> bytes:
        board = self.definition
        keys = self.stage_keys()
        properties = cast(
            "Row",
            board.model_dump(
                mode="json",
                by_alias=True,
                exclude={
                    "id",
                    "stages",
                    "transitions",
                    "entry_stage_ids",
                    "default_stage_id",
                },
            ),
        )
        return pack_json(
            properties
            | {
                "stages": [
                    stage.model_dump(mode="json", by_alias=True, exclude={"id"})
                    for stage in board.stages
                ],
                "transitions": [
                    edge.model_dump(
                        mode="json",
                        by_alias=True,
                        exclude={"id", "from_stage_id", "to_stage_id"},
                    )
                    | {
                        "fromStageId": keys[edge.from_stage_id],
                        "toStageId": keys[edge.to_stage_id],
                    }
                    for edge in board.transitions
                ],
                "entryStageIds": [keys[identity] for identity in board.entry_stage_ids],
                "defaultStageId": keys[board.default_stage_id],
            }
        )

    def identities(self) -> dict[tuple[str, ...], str]:
        board = self.definition
        keys = self.stage_keys()
        return (
            {("task_board",): str(board.id)}
            | {("task_stage", key): str(identity) for identity, key in keys.items()}
            | {
                (
                    "task_transition",
                    keys[edge.from_stage_id],
                    keys[edge.to_stage_id],
                ): str(edge.id)
                for edge in board.transitions
            }
        )


def _board_token(identity: UUID) -> str:
    return f"mp_task_board/{pack_json([str(identity)]).decode()}"


def _read_board(token: str, row: Row) -> _Board:
    owner = row.get("list_id")
    position = row.get("position")
    raw = row.get("definition")
    if (
        not isinstance(owner, str)
        or not owner
        or type(position) is not int
        or position < 0
        or not is_string_object(raw)
        or set(row) != {"id", "list_id", "position", "definition"}
    ):
        msg = "Invalid task board row in backup"
        raise InvalidBackupError(msg)
    for member in ("stages", "transitions"):
        nodes = raw.get(member)
        if not is_object_array(nodes) or any(
            not is_string_object(node) or "id" not in node for node in nodes
        ):
            msg = "Archived task board graph identities must be explicit"
            raise InvalidBackupError(msg)
    try:
        board = TaskBoard.model_validate(raw)
    except (ValidationError, ValueValidationError) as exc:
        msg = "Invalid task board definition in backup"
        raise InvalidBackupError(msg) from exc
    if str(board.id) != row["id"] or token != _board_token(board.id):
        msg = "Task board identity disagrees with its backup row"
        raise InvalidBackupError(msg)
    return _Board(owner, position, board)


def _boards(rows: Mapping[str, Row]) -> dict[tuple[str, str], _Board]:
    result: dict[tuple[str, str], _Board] = {}
    positions: set[tuple[str, int]] = set()
    for token, row in rows.items():
        if not token.startswith("mp_task_board/"):
            continue
        board = _read_board(token, row)
        position = board.owner, board.position
        if board.key in result or position in positions:
            msg = "Task boards require unique keys and positions within a list"
            raise InvalidBackupError(msg)
        result[board.key] = board
        positions.add(position)
    return result


def plan_board_identities(
    incoming: Mapping[str, Row],
    installed: Mapping[str, Row],
    allocate: Callable[[str, str], str],
) -> dict[str, str]:
    """Return aliases for boards, stages and transitions without modifying rows.

    Callers put owner and other cross-resource references in destination identity
    space first. Graph-local UUIDs are then compared via their semantic endpoints.
    """
    source = _boards(incoming)
    existing = _boards(installed)
    occupied = {
        identity
        for board in existing.values()
        for identity in board.identities().values()
    }
    aliases: dict[str, str] = {}
    targets: set[str] = set()
    for key, board in source.items():
        local = existing.get(key)
        if local is not None and board.semantic_document() != local.semantic_document():
            msg = "Task boards with the same key in one list differ"
            raise InvalidBackupError(msg)
        local_ids = local.identities() if local else {}
        for handle, identity in board.identities().items():
            target = local_ids[handle] if local else allocate(handle[0], identity)
            if (
                identity in aliases
                or target in targets
                or (local is None and target in occupied)
            ):
                msg = "Task board graph identities cannot be mapped unambiguously"
                raise InvalidBackupError(msg)
            aliases[identity] = target
            targets.add(target)
    return aliases


def _remap(identity: UUID, aliases: Mapping[str, str]) -> UUID:
    if (target := aliases.get(str(identity))) is None:
        return identity
    try:
        return UUID(target)
    except ValueError as exc:
        msg = "Task board backup reference resolved to an invalid UUID"
        raise InvalidBackupError(msg) from exc


def _project(
    incoming: Mapping[str, Row], transform: Callable[[_Board], _Board]
) -> dict[str, Row]:
    projected: dict[str, Row] = {}
    for token, row in incoming.items():
        if not token.startswith("mp_task_board/"):
            projected[token] = row
            continue
        board = transform(_read_board(token, row))
        identity = str(board.definition.id)
        target = _board_token(board.definition.id)
        if target in projected:
            msg = "Task board backup rows resolved to a duplicate identity"
            raise InvalidBackupError(msg)
        projected[target] = row | {
            "id": identity,
            "list_id": board.owner,
            "definition": board.definition.model_dump(mode="json", by_alias=True),
        }
    return projected


def project_board_rows(
    incoming: Mapping[str, Row], aliases: Mapping[str, str]
) -> dict[str, Row]:
    """Apply board and graph aliases to the row token and the graph-local refs."""

    def transform(value: _Board) -> _Board:
        board = value.definition
        stages = tuple(
            stage.model_copy(update={"id": _remap(stage.id, aliases)})
            for stage in board.stages
        )
        transitions = tuple(
            edge.model_copy(
                update={
                    "id": _remap(edge.id, aliases),
                    "from_stage_id": _remap(edge.from_stage_id, aliases),
                    "to_stage_id": _remap(edge.to_stage_id, aliases),
                }
            )
            for edge in board.transitions
        )
        return _Board(
            value.owner,
            value.position,
            board.model_copy(
                update={
                    "id": _remap(board.id, aliases),
                    "stages": stages,
                    "transitions": transitions,
                    "entry_stage_ids": tuple(
                        _remap(identity, aliases) for identity in board.entry_stage_ids
                    ),
                    "default_stage_id": _remap(board.default_stage_id, aliases),
                }
            ),
        )

    return _project(incoming, transform)


def project_board_positions(
    projected: Mapping[str, Row], installed: Mapping[str, Row]
) -> dict[str, Row]:
    """Keep local order when adding imported boards to an existing list."""
    incoming = _boards(projected)
    existing = _boards(installed)
    local_by_id = {board.definition.id: board for board in existing.values()}
    last_by_owner: dict[str, int] = {}
    for board in existing.values():
        last_by_owner[board.owner] = max(
            last_by_owner.get(board.owner, -1), board.position
        )

    ordered = sorted(incoming.values(), key=lambda board: (board.owner, board.position))
    result = dict(projected)
    for board in ordered:
        identity = board.definition.id
        if local := local_by_id.get(identity):
            position = local.position
        elif board.owner in last_by_owner:
            position = last_by_owner[board.owner] + 1
            last_by_owner[board.owner] = position
        else:
            continue
        if position != board.position:
            token = _board_token(identity)
            result[token] = projected[token] | {"position": position}
    return result


def project_board_references(
    incoming: Mapping[str, Row], aliases: Mapping[str, str]
) -> dict[str, Row]:
    """Resolve the list owner, workflow hooks and resource IDs outside the graph."""

    def remap_list(identities: tuple[UUID, ...]) -> tuple[UUID, ...]:
        return tuple(_remap(identity, aliases) for identity in identities)

    def transform(value: _Board) -> _Board:
        board = value.definition
        stages = tuple(
            stage.model_copy(
                update={
                    "workflow_ids": remap_list(stage.workflow_ids),
                    "exit_workflow_ids": remap_list(stage.exit_workflow_ids),
                }
            )
            for stage in board.stages
        )
        transitions = tuple(
            edge.model_copy(update={"workflow_ids": remap_list(edge.workflow_ids)})
            for edge in board.transitions
        )
        return _Board(
            aliases.get(value.owner, value.owner),
            value.position,
            board.model_copy(
                update={
                    "stages": stages,
                    "transitions": transitions,
                    "auto_resource_ids": remap_list(board.auto_resource_ids),
                }
            ),
        )

    return _project(incoming, transform)
