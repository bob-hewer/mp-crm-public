"""Choices for reservations affected by a finish-to-start dependency."""

from datetime import datetime
from typing import Literal, Self

from pydantic import Field, model_validator

from mp_crm.records.errors import fail_value
from mp_crm.records.resource_booking import ResourceModel


class BookingChoice(ResourceModel):
    action: Literal["shortenPredecessor", "moveBooking"]
    start_at: datetime | None = Field(default=None, alias="startAt")

    @model_validator(mode="after")
    def valid(self) -> Self:
        if (self.action == "moveBooking") != (self.start_at is not None):
            fail_value("Choose a start for the proposed booking move")
        if self.start_at is not None and self.start_at.utcoffset() is None:
            fail_value("The proposed booking start must include a time zone")
        return self
