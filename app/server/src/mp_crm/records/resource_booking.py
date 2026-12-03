"""Resource booking command shapes and guarded record-operation context."""

from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from mp_crm.core.contracts.value_shapes import is_object_array, is_object_tuple
from mp_crm.presentation.calendar_values import timezone_name
from mp_crm.records.errors import fail_value
from mp_crm.records.resource_intervals import Interval, parse_hours

TARGETS = ("PlanningResource", "Performer")
RESOURCE_GRANT_LISTS = {"allBookingUsers": "bookingUsers", "allManagers": "managers"}
RESERVATIONS = frozenset({"Booking", "Occupancy"})
RESOURCE_OBJECTS = frozenset({"ResourceSection", *TARGETS, *RESERVATIONS})
_BOOKING_AUTHORITY: ContextVar[bool] = ContextVar(
    "resource_reservation_write", default=False
)
_ACCOUNT_AUTHORITY: ContextVar[bool] = ContextVar(
    "resource_contact_account_write", default=False
)


def writing_reservations() -> bool:
    return _BOOKING_AUTHORITY.get()


@contextmanager
def reservation_write() -> Generator[None]:
    token = _BOOKING_AUTHORITY.set(True)
    try:
        yield
    finally:
        _BOOKING_AUTHORITY.reset(token)


@contextmanager
def account_contact_write() -> Generator[None]:
    token = _ACCOUNT_AUTHORITY.set(True)
    try:
        yield
    finally:
        _ACCOUNT_AUTHORITY.reset(token)


def require_reservation_command(object_key: str, relation: str | None = None) -> None:
    if object_key in RESERVATIONS and not _BOOKING_AUTHORITY.get():
        fail_value("Change resource reservations through the resource calendar")
    if object_key == "User" and relation == "contact" and not _ACCOUNT_AUTHORITY.get():
        fail_value("Link the contact from user administration")


class ResourceModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)


class ResourceWindow(ResourceModel):
    start_at: datetime = Field(alias="startAt")
    end_at: datetime = Field(alias="endAt")

    @property
    def interval(self) -> Interval:
        return Interval.checked(self.start_at, self.end_at)

    @model_validator(mode="after")
    def valid_range(self) -> Self:
        Interval.checked(self.start_at, self.end_at)
        return self


class Requirement(ResourceModel):
    target_id: UUID = Field(alias="targetId")
    quantity: Annotated[int, Field(gt=0, le=1000000, strict=True)] = 1


class Allocation(ResourceWindow, Requirement):
    id: UUID | None = None


class Fences(ResourceModel):
    expected_versions: dict[UUID, Annotated[int, Field(gt=0, strict=True)]] = Field(
        alias="expectedVersions"
    )
    model_revisions: dict[str, str] = Field(alias="modelRevisions")


class BookingContext(ResourceModel):
    object_key: str = Field(alias="objectKey")
    record_id: UUID = Field(alias="recordId")


class NewTask(ResourceModel):
    board_id: UUID | None = Field(default=None, alias="boardId")
    type_id: str | None = Field(default=None, alias="typeId")
    name: str = Field(min_length=1, max_length=255)
    context: BookingContext | None = None
    list_id: UUID | None = Field(default=None, alias="listId")


class ReservationChange(ResourceWindow, Fences):
    responsible_performer: UUID | None = Field(
        default=None, alias="responsiblePerformerId"
    )
    new_task: NewTask | None = Field(default=None, alias="newTask")
    standalone: bool
    title: str = Field(min_length=1, max_length=255)
    task_id: UUID | None = Field(default=None, alias="taskId")
    allocations: list[Allocation] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def allocation_ranges(self) -> Self:
        if self.responsible_performer and (
            not (self.new_task or self.task_id)
            or not any(
                a.target_id == self.responsible_performer for a in self.allocations
            )
        ):
            fail_value("Choose a booked performer for the linked task")
        if self.new_task and self.task_id:
            fail_value("Choose an existing or new task")
        if self.standalone and (
            len(self.allocations) != 1 or self.interval != self.allocations[0].interval
        ):
            fail_value("An independent slot has one allocation covering its interval")
        if any(not self.interval.includes(a.interval) for a in self.allocations):
            fail_value("Allocations must be contained in the booked session")
        ids = [a.id for a in self.allocations if a.id is not None]
        if len(ids) != len(set(ids)):
            fail_value("An allocation cannot be specified twice")
        return self


class Availability(ResourceWindow):
    include_rescheduling: bool = Field(default=False, alias="includeRescheduling")
    duration_seconds: int = Field(gt=0, alias="durationSeconds")
    requirements: list[Requirement] = Field(min_length=1, max_length=100)


class CalendarWindow(ResourceWindow):
    target_ids: list[UUID] = Field(alias="targetIds", max_length=300)


class ContactLink(ResourceModel):
    contact_id: UUID | None = Field(alias="contactId")
    expected_version: int = Field(alias="expectedVersion", gt=0)
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")


ResourceKind = Literal["place", "person", "equipment"]


def resource_creation_defaults(
    key: str, values: dict[str, object]
) -> dict[str, object]:
    # A schema default would backfill existing resources and broaden their grants.
    if key not in TARGETS or "allBookingUsers" in values:
        return values
    return {**values, "allBookingUsers": "bookingUsers" not in values}


def validate_resource_configuration(key: str, values: dict[str, object]) -> None:
    if key not in TARGETS:
        return
    if (limit := values.get("wipLimit")) is not None and (
        type(limit) is not int or limit < 0
    ):
        fail_value("Work-in-progress limit must be a non-negative integer")
    if "capacity" in values:
        capacity = values["capacity"]
        if type(capacity) is not int or capacity <= 0:
            fail_value("Resource capacity must be a positive integer")
    if "timeZone" in values:
        zone = values["timeZone"]
        if not isinstance(zone, str):
            fail_value("Choose a valid resource time zone")
        timezone_name(zone)
    if (hours := values.get("workingHours")) is not None:
        if not (is_object_array(hours) or is_object_tuple(hours)) or not all(
            isinstance(h, str) for h in hours
        ):
            fail_value("Working hours must be a list of weekly windows")
        parse_hours(tuple(str(h) for h in hours))
