"""Bounded static subscription definitions, independent of handler implementations."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_text
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import HandlerKey

MAX_OBJECT_KEY_LENGTH = 63


if TYPE_CHECKING:
    from collections.abc import Sequence


MAX_SUBSCRIPTIONS = 64


@dataclass(frozen=True, slots=True)
class Subscription:
    key: str
    version: int
    event_type: str
    handler: HandlerKey
    object_key: str | None = None

    def validate(self) -> None:
        HandlerKey(self.key, self.version).validate()
        self.handler.validate()
        HandlerKey(self.event_type, 1).validate()
        if self.object_key is not None and (
            not is_text(self.object_key)
            or not self.object_key
            or len(self.object_key) > MAX_OBJECT_KEY_LENGTH
        ):
            raise ExecutionValidationError


class SubscriptionRegistry:
    def __init__(self, subscriptions: Sequence[Subscription] = ()) -> None:
        if len(subscriptions) > MAX_SUBSCRIPTIONS:
            raise ExecutionValidationError
        self._subscriptions = tuple(subscriptions)
        seen: set[str] = set()
        for subscription in self._subscriptions:
            subscription.validate()
            if subscription.key in seen:
                raise ExecutionValidationError
            seen.add(subscription.key)

    def matching(self, event_type: str, object_key: str) -> tuple[Subscription, ...]:
        return tuple(
            item
            for item in self._subscriptions
            if item.event_type == event_type and item.object_key in {None, object_key}
        )
