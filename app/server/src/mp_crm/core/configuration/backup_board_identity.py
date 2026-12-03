"""Plan portable board and graph identities within their resolved lists."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast
from uuid import UUID

from pydantic import ValidationError

from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.pipelines.validation import validate_configuration
from mp_crm.presentation.entity_ui import validate_kanban_aggregate
from mp_crm.records.errors import RecordError, ValueValidationError
from mp_crm.records.task_boards import (
    BoardChange,
    TaskBoard,
    TypeCatalog,
    initial_types,
)
from mp_crm.records.task_dependencies import DependencyRules

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from mp_crm.core.configuration.backup_projection import Row
    from mp_crm.pipelines.validation import PipelineWorkflowLookup
    from mp_crm.records.models import ObjectDefinition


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


@dataclass(frozen=True)
class TaskGraphReferences:
    boards: dict[str, tuple[str, str]]
    stages: dict[str, tuple[str, str]]
    root_owners: dict[str, str]

    @classmethod
    def from_rows(
        cls, rows: Mapping[str, Row], roots: Mapping[str, str]
    ) -> TaskGraphReferences:
        boards = _boards(rows)
        return cls(
            {str(item.definition.id): item.key for item in boards.values()},
            {
                str(stage.id): (str(item.definition.id), stage.key)
                for item in boards.values()
                for stage in item.definition.stages
            },
            {task: owner for owner, task in roots.items()},
        )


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
        local_ids = local.identities() if local else {}
        for handle, identity in board.identities().items():
            target = local_ids.get(handle) or allocate(handle[0], identity)
            if (
                identity in aliases
                or target in targets
                or (handle not in local_ids and target in occupied)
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
    """Resolve record references. Workflow hooks keep their authored IDs."""

    def transform(value: _Board) -> _Board:
        board = value.definition
        resources = tuple(_remap(key, aliases) for key in board.auto_resource_ids)
        return _Board(
            aliases.get(value.owner, value.owner),
            value.position,
            board.model_copy(update={"auto_resource_ids": resources}),
        )

    return _project(incoming, transform)


def _project_transition_rules(edge: Row, aliases: Mapping[str, str]) -> Row:
    raw = edge.get("transition_rules")
    if raw is None:
        return edge
    try:
        rules = DependencyRules.model_validate(raw)
    except (ValidationError, ValueValidationError) as exc:
        msg = "Invalid archived task predecessor rules"
        raise InvalidBackupError(msg) from exc
    updated = tuple(
        rule.model_copy(
            update={
                "predecessor_stage_id": _remap(rule.predecessor_stage_id, aliases),
                "successor_board_id": _remap(rule.successor_board_id, aliases),
                "allowed_stage_ids": tuple(
                    _remap(stage, aliases) for stage in rule.allowed_stage_ids
                ),
            }
        )
        for rule in rules.stage_rules
    )
    if updated == rules.stage_rules:
        return edge
    projected = rules.model_copy(update={"stage_rules": updated})
    return edge | {"transition_rules": projected.model_dump(mode="json", by_alias=True)}


def project_task_board_refs(
    tasks: Mapping[str, Row], aliases: Mapping[str, str]
) -> dict[str, Row]:
    result: dict[str, Row] = {}
    for key, row in tasks.items():
        values = cast("Row", row["values"])
        assigned = {
            field: aliases.get(source, source)
            for field in ("boardId", "stageId")
            if isinstance(source := values.get(field), str)
        }
        relations = cast("dict[str, list[Row]]", row["relations"])
        if edges := relations.get("predecessors"):
            relations = relations | {
                "predecessors": [
                    _project_transition_rules(edge, aliases) for edge in edges
                ]
            }
        result[key] = row | {"values": values | assigned, "relations": relations}
    return result


def changes_board_catalogue(rows: Mapping[str, Row]) -> bool:
    return any(
        token.startswith(
            ("mp_task_board/", "mp_task_board_list/", "mp_task_type_catalog/")
        )
        for token in rows
    )


def board_assignment_issues(
    tasks: Mapping[str, Row], settings: Mapping[str, Row]
) -> list[Row]:
    boards = {
        str(board.definition.id): board.definition
        for board in _boards(settings).values()
    }
    stages = {
        key: {str(stage.id) for stage in board.stages} for key, board in boards.items()
    }
    all_stages = {stage for group in stages.values() for stage in group}
    issues: list[Row] = []

    for task, row in tasks.items():
        values = cast("Row", row["values"])
        board = values.get("boardId")
        stage = values.get("stageId")
        if board is not None and str(board) not in boards:
            issues.append(_missing(task, "boardId", board, "taskBoard"))
        elif stage is not None and str(stage) not in stages.get(str(board), set()):
            issues.append(_missing(task, "stageId", stage, "taskStage"))
        relations = cast("dict[str, list[Row]]", row["relations"])
        issues.extend(
            _rule_issues(task, relations.get("predecessors", []), stages, all_stages)
        )
    return issues


def _missing(task: str, field: str, reference: object, expected: str) -> Row:
    return dependency_issue(
        section="records:Task",
        entity="Task",
        identity=task,
        field=field,
        reference=reference,
        expected=expected,
        reason="missingTarget",
    )


def _rule_issues(
    task: str, edges: list[Row], stages: dict[str, set[str]], all_stages: set[str]
) -> list[Row]:
    issues: list[Row] = []
    for edge in edges:
        if edge.get("transition_rules") is None:
            continue
        try:
            rules = DependencyRules.model_validate(edge["transition_rules"])
        except (ValidationError, ValueValidationError):
            issues.append(
                _missing(task, "predecessors.transition_rules", None, "taskStage")
            )
            continue
        for rule in rules.stage_rules:
            if str(rule.predecessor_stage_id) not in all_stages:
                issues.append(
                    _missing(
                        task,
                        "predecessorStageId",
                        rule.predecessor_stage_id,
                        "taskStage",
                    )
                )
            if str(rule.successor_board_id) not in stages:
                issues.append(
                    _missing(
                        task, "successorBoardId", rule.successor_board_id, "taskBoard"
                    )
                )
            else:
                issues.extend(
                    _missing(task, "allowedStageIds", allowed, "taskStage")
                    for allowed in rule.allowed_stage_ids
                    if str(allowed) not in stages[str(rule.successor_board_id)]
                )
    return issues


def _catalog_issue(identity: object, field: str, target: object, expected: str) -> Row:
    return dependency_issue(
        section="settings",
        entity="mp_task_board_list",
        identity=identity,
        field=field,
        reference=target,
        expected=expected,
        reason="invalidReference",
    )


async def validate_board_catalogue(
    settings: Mapping[str, Row],
    definitions: tuple[ObjectDefinition, ...],
    workflows: PipelineWorkflowLookup,
) -> list[Row]:
    """Validate resulting lists using the board editor's contracts."""
    boards = _boards(settings)
    by_owner: dict[str, list[TaskBoard]] = defaultdict(list)
    for board in boards.values():
        by_owner[board.owner].append(board.definition)
    types = settings.get("mp_task_type_catalog/[1]")
    try:
        catalog = (
            TypeCatalog.model_validate(
                {"revision": types.get("revision"), "types": types.get("types")}
            ).types
            if types
            else initial_types()
        )
    except (ValidationError, ValueValidationError):
        return [_catalog_issue(None, "types", None, "row")]
    task = next((item for item in definitions if item.key == "Task"), None)
    if task is None and boards:
        return [_catalog_issue(None, "Task", "Task", "objectKey")]
    issues: list[Row] = []
    for token, row in settings.items():
        if not token.startswith("mp_task_board_list/"):
            continue
        owner = str(row.get("list_id"))
        models = by_owner.get(owner, [])
        try:
            change = BoardChange.model_validate(
                {
                    "expectedRevision": row.get("revision"),
                    "listAllowedTypeIds": row.get("allowed_type_ids"),
                    "listDefaultChildTypeId": row.get("default_child_type_id"),
                    "listResourceIds": row.get("resource_ids") or [],
                    "boards": [model.model_dump(by_alias=True) for model in models],
                }
            )
            change.configured(catalog, change.list_allowed_type_ids)
        except (ValidationError, ValueValidationError):
            issues.append(_catalog_issue(owner, "allowed_type_ids", None, "row"))
            continue
        for model in models:
            issues.extend(
                _catalog_issue(owner, "autoResourceIds", entry, "record")
                for entry in model.auto_resource_ids
                if entry not in change.list_resource_ids
            )
            if task:
                issues.extend(
                    await _board_graph_issues(model, task, definitions, workflows)
                )
    return issues


async def _board_graph_issues(
    board: TaskBoard,
    task: ObjectDefinition,
    definitions: tuple[ObjectDefinition, ...],
    workflows: PipelineWorkflowLookup,
) -> list[Row]:
    config = PipelineConfiguration(
        statusField="stageId",
        pipelineField="boardId",
        pipelines=(board.pipeline(),),
    )
    try:
        if board.aggregate_field:
            validate_kanban_aggregate(
                task.fields, board.aggregate_field, board.aggregate_operation
            )
        await validate_configuration(config, task, workflows, definitions=definitions)
    except RecordError:
        # The common validator reports the first invalid hook. Include every
        # missing or incompatible workflow reference from this graph.
        hooks = {
            (hook, "workflowIds")
            for node in (*board.stages, *board.transitions)
            for hook in node.workflow_ids
        } | {
            (hook, "exitWorkflowIds")
            for stage in board.stages
            for hook in stage.exit_workflow_ids
        }
        issues = [
            dependency_issue(
                section="settings",
                entity="mp_task_board",
                identity=board.id,
                field=field,
                reference=hook,
                expected="workflow",
                reason="invalidReference",
            )
            for hook, field in sorted(hooks)
            if not await workflows.accepts_pipeline_hook(hook, "Task")
        ]
        return issues or [
            dependency_issue(
                section="settings",
                entity="mp_task_board",
                identity=board.id,
                field="definition",
                reference=board.key,
                expected="taskBoard",
                reason="invalidReference",
            )
        ]
    return []
