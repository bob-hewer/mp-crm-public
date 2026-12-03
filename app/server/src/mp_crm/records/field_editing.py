"""Field participation and write fencing shared by every record writer."""

from abc import ABC, abstractmethod
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import UUID

from mp_crm.records.errors import fail_conflict
from mp_crm.records.models import RecordResult

EDIT_TOKENS: ContextVar[dict[str, str] | None] = ContextVar(
    "field_edit_tokens", default=None
)
OCCUPIED = "Поле занято другим пользователем"


@dataclass(frozen=True)
class FieldAddress:
    object_key: str
    record_id: UUID
    field_key: str

    @property
    def key(self) -> str:
        return f"{self.object_key}:{self.record_id}:{self.field_key}"


@dataclass
class FieldEditor:
    actor_id: UUID
    label: str
    connection: UUID
    ordinal: int
    expires: datetime


@dataclass
class FieldEditState:
    generation: int = 0
    ordinal: int = 0
    exclusive: str | None = None
    editors: dict[str, FieldEditor] = field(default_factory=dict[str, FieldEditor])
    revoked: dict[str, datetime] = field(default_factory=dict[str, datetime])

    def expire(self) -> None:
        now = datetime.now(UTC)
        self.editors = {
            token: editor
            for token, editor in self.editors.items()
            if editor.expires > now
        }
        if self.exclusive not in self.editors:
            self.exclusive = None
        self.revoked = {
            key: expiry for key, expiry in self.revoked.items() if expiry > now
        }


class IFieldEditingRepository(ABC):
    @abstractmethod
    async def read(self, address: FieldAddress) -> FieldEditState: ...

    @abstractmethod
    async def read_many(
        self, addresses: tuple[FieldAddress, ...]
    ) -> dict[str, FieldEditState]: ...

    @abstractmethod
    async def lock(self, address: FieldAddress) -> FieldEditState: ...

    async def lock_many(
        self, addresses: tuple[FieldAddress, ...]
    ) -> dict[str, FieldEditState]:
        return {
            address.key: await self.lock(address)
            for address in sorted(addresses, key=lambda item: item.key)
        }

    @abstractmethod
    async def save(
        self,
        address: FieldAddress,
        state: FieldEditState,
        *,
        notify: bool = True,
        defer_notify: bool = False,
    ) -> None: ...

    @abstractmethod
    async def addresses(self, connection: UUID) -> tuple[FieldAddress, ...]: ...


class RecordEditGate:
    """Runs inside the record transaction; tokens never bypass ordinary ACL."""

    def __init__(self, repository: IFieldEditingRepository) -> None:
        self._repository = repository

    async def check(self, actor: UUID | None, address: FieldAddress) -> bool:
        state = await self._repository.lock(address)
        return self._check_state(actor, address, state)

    async def check_many(
        self, actor: UUID | None, addresses: tuple[FieldAddress, ...]
    ) -> dict[str, bool]:
        states = await self._repository.lock_many(addresses)
        return {
            address.key: self._check_state(actor, address, states[address.key])
            for address in addresses
        }

    @staticmethod
    def _check_state(
        actor: UUID | None, address: FieldAddress, state: FieldEditState
    ) -> bool:
        state.expire()
        token = (EDIT_TOKENS.get() or {}).get(address.key)
        editor = state.editors.get(token) if token else None
        if token and (editor is None or editor.actor_id != actor):
            fail_conflict(OCCUPIED)
        if state.exclusive and state.exclusive != token:
            fail_conflict(OCCUPIED)
        return editor is not None

    async def prepare(
        self,
        actor: UUID | None,
        record: RecordResult,
        values: dict[str, object],
        expected: int,
    ) -> int:
        coordinated = bool(values)
        for key in sorted(values):
            address = FieldAddress(record.object_key, record.id, key)
            registered = await self.check(actor, address)
            coordinated = coordinated and registered
        # Only registered inline participation opts into the agreed last-commit policy.
        return record.version if coordinated else expected

    async def finish(self, record: RecordResult, values: dict[str, object]) -> None:
        for key in sorted(values):
            address = FieldAddress(record.object_key, record.id, key)
            token = (EDIT_TOKENS.get() or {}).get(address.key)
            if not token:
                continue
            state = await self._repository.lock(address)
            if token not in state.editors:
                continue
            del state.editors[token]
            if state.exclusive == token:
                state.exclusive = None
            await self._repository.save(address, state, defer_notify=True)
