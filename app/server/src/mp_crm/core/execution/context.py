"Trusted principal/trace propagation, never a service locator or a JSON admin claim."

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from mp_crm.core.contracts.value_shapes import is_uuid
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.json_codec import canonical_json, json_object

if TYPE_CHECKING:
    from collections.abc import Generator


MAX_AUTOMATION_DEPTH = 8
ORIGINS = frozenset(
    {"api", "maintenance", "worker", "schema", "calculation", "workflow", "schedule"}
)


@dataclass(frozen=True, slots=True)
class ExecutionContext:
    actor_user_id: UUID | None
    effective_user_id: UUID | None
    correlation_id: UUID
    causation_id: UUID | None = None
    origin: str = "maintenance"
    suppress_automation: bool = False
    depth: int = 0
    suppress_n8n: bool = False

    def validate(self, *, job: bool = False) -> None:
        if self.origin not in ORIGINS or not is_uuid(self.correlation_id):
            raise ExecutionValidationError
        if (
            type(self.suppress_automation) is not bool
            or type(self.suppress_n8n) is not bool
            or type(self.depth) is not int
            or not 0 <= self.depth <= MAX_AUTOMATION_DEPTH
        ):
            raise ExecutionValidationError
        for value in (self.actor_user_id, self.effective_user_id, self.causation_id):
            if value is not None and not is_uuid(value):
                raise ExecutionValidationError
        if (self.actor_user_id is None) != (self.effective_user_id is None):
            raise ExecutionValidationError
        if job and self.effective_user_id is None:
            raise ExecutionValidationError

    def payload(self) -> dict[str, object]:
        self.validate()
        return {
            "version": 1,
            "actorUserId": str(self.actor_user_id) if self.actor_user_id else None,
            "effectiveUserId": str(self.effective_user_id)
            if self.effective_user_id
            else None,
            "correlationId": str(self.correlation_id),
            "causationId": str(self.causation_id) if self.causation_id else None,
            "origin": self.origin,
            "suppressAutomation": self.suppress_automation,
            "depth": self.depth,
            "suppressN8n": self.suppress_n8n,
        }

    def encoded(self) -> str:
        return canonical_json(self.payload())

    def semantic_payload(self) -> dict[str, object]:
        # A retry of the same HTTP request receives a new correlation ID, not new
        # authority.
        return {
            key: value
            for key, value in self.payload().items()
            if key not in {"correlationId", "causationId"}
            and (key != "suppressN8n" or value is True)
        }

    @classmethod
    def decode(cls, encoded: str) -> ExecutionContext:
        raw = json_object(encoded)
        # Existing queued jobs and immutable audit contexts predate n8n delivery.
        raw.setdefault("suppressN8n", False)
        expected = {
            "version",
            "actorUserId",
            "effectiveUserId",
            "correlationId",
            "causationId",
            "origin",
            "suppressAutomation",
            "depth",
            "suppressN8n",
        }
        if (
            set(raw) != expected
            or type(raw["version"]) is not int
            or raw["version"] != 1
        ):
            raise ExecutionValidationError
        try:
            actor = (
                UUID(raw["actorUserId"])
                if isinstance(raw["actorUserId"], str)
                else None
            )
            effective = (
                UUID(raw["effectiveUserId"])
                if isinstance(raw["effectiveUserId"], str)
                else None
            )
            correlation = UUID(str(raw["correlationId"]))
            cause = (
                UUID(raw["causationId"])
                if isinstance(raw["causationId"], str)
                else None
            )
        except (ValueError, TypeError, AttributeError):
            raise ExecutionValidationError from None
        if any(
            raw[key] is not None and not isinstance(raw[key], str)
            for key in ("actorUserId", "effectiveUserId", "causationId")
        ):
            raise ExecutionValidationError
        if (
            not isinstance(raw["origin"], str)
            or type(raw["suppressAutomation"]) is not bool
            or type(raw["depth"]) is not int
            or type(raw["suppressN8n"]) is not bool
        ):
            raise ExecutionValidationError
        result = cls(
            actor,
            effective,
            correlation,
            cause,
            raw["origin"],
            raw["suppressAutomation"],
            raw["depth"],
            raw["suppressN8n"],
        )
        result.validate()
        return result


_context: ContextVar[ExecutionContext | None] = ContextVar(
    "mp_execution_context", default=None
)


def current_context() -> ExecutionContext:
    value = _context.get()
    if value is None:
        raise ExecutionValidationError
    return value


@contextmanager
def execution_context(context: ExecutionContext) -> Generator[None]:
    context.validate()
    previous = _context.get()
    if (
        previous is not None
        and previous.effective_user_id is not None
        and previous.effective_user_id != context.effective_user_id
    ):
        raise ExecutionValidationError
    token = _context.set(context)
    try:
        yield
    finally:
        _context.reset(token)


@contextmanager
def ensure_context() -> Generator[None]:
    if _context.get() is not None:
        yield
        return
    with execution_context(ExecutionContext(None, None, uuid4())):
        yield


@contextmanager
def mutation_context(
    *, ignore_n8n_trigger: bool = False, ignore_workflows: bool = False
) -> Generator[None]:
    with ensure_context():
        previous = current_context()
        with execution_context(
            replace(
                previous,
                suppress_automation=previous.suppress_automation or ignore_workflows,
                suppress_n8n=previous.suppress_n8n
                or ignore_n8n_trigger
                or ignore_workflows,
            )
        ):
            yield


@contextmanager
def actor_context(user_id: UUID, *, origin: str = "api") -> Generator[None]:
    with ensure_context():
        previous = current_context()
        selected = replace(
            previous,
            actor_user_id=previous.actor_user_id or user_id,
            effective_user_id=user_id,
            origin=origin if previous.effective_user_id is None else previous.origin,
        )
        with execution_context(selected):
            yield
