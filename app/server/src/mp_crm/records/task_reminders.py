"""The current personal schedule of a Task's reminders."""

from dataclasses import dataclass
from typing import Annotated, Literal, Protocol
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field


class DeadlineReminder(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    kind: Literal["before_deadline", "before_start", "before_end"]
    minutes: int = Field(ge=0, le=43_200, strict=True)


class DateTimeReminder(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    kind: Literal["at_time"]
    run_at: AwareDatetime = Field(alias="runAt")


type ReminderRule = Annotated[
    DeadlineReminder | DateTimeReminder, Field(discriminator="kind")
]
type ReminderRules = Annotated[tuple[ReminderRule, ...], Field(max_length=10)]


@dataclass(frozen=True, slots=True)
class TaskReminders:
    task_id: UUID
    recipient: UUID
    revision: UUID
    rules: ReminderRules


class ITaskReminderRepository(Protocol):
    async def get(self, task_id: UUID, recipient: UUID) -> TaskReminders | None: ...
    async def for_task(self, task_id: UUID) -> tuple[TaskReminders, ...]: ...
    async def save(self, reminders: TaskReminders) -> None: ...
