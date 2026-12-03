"""Board placement values produced by the list distribution command."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.records.errors import fail_rule

PLACEMENT_FIELDS = frozenset({"boardId", "stageId", "typeId"})


@dataclass(frozen=True, slots=True)
class TaskPlacement:
    board: UUID | None
    stage: UUID | None
    task_type: str | None
    completed: bool | None = None
    cancelled: bool = False

    @property
    def outcome(self) -> str | None:
        if self.completed is None:
            return None
        if self.cancelled:
            return "failure"
        return "success" if self.completed else "open"

    def values(self) -> dict[str, object]:
        return {
            "boardId": str(self.board) if self.board else None,
            "stageId": str(self.stage) if self.stage else None,
            "typeId": self.task_type,
        }


def check_placement_values(
    values: dict[str, object], placement: TaskPlacement | None
) -> None:
    keys = PLACEMENT_FIELDS.intersection(values)
    if keys and (
        placement is None or any(values[k] != placement.values()[k] for k in keys)
    ):
        fail_rule("Change task board placement through the distribution command")
