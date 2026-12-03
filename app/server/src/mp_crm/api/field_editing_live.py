"""Per-connection subscriptions and authenticated field coordination frames."""

from typing import Literal, cast
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from mp_crm.core.access.errors import AccessError
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.auth.models import AuthenticatedSession
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.identity.errors import IdentityError
from mp_crm.core.presentation.live_updates import parse_record_scopes
from mp_crm.records.errors import RecordError
from mp_crm.records.field_editing import FieldAddress

MAX_FRAME_SIZE = 8192
MAX_WATCHED_FIELDS = 512


class Address(BaseModel):
    model_config = ConfigDict(extra="forbid")
    objectKey: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,62}$")  # noqa: N815 - wire contract
    recordId: UUID  # noqa: N815 - wire contract
    fieldKey: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,62}$")  # noqa: N815 - wire contract

    def address(self) -> FieldAddress:
        return FieldAddress(self.objectKey, self.recordId, self.fieldKey)


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal[
        "field.begin",
        "field.end",
        "field.priority",
        "field.watch",
        "field.unwatch",
        "field.heartbeat",
    ]
    requestId: UUID  # noqa: N815 - wire contract
    address: Address | None = None
    addresses: list[Address] | None = Field(default=None, min_length=1, max_length=50)
    token: UUID | None = None


class FieldEditingLive:
    def __init__(
        self, editing: FieldEditing, sessions: SessionAccess, token: str | None
    ) -> None:
        self._editing, self._sessions, self._token = editing, sessions, token
        self._connection = uuid4()
        self._watched: dict[str, FieldAddress] = {}

    @property
    def watched_objects(self) -> frozenset[str]:
        return frozenset(address.object_key for address in self._watched.values())

    async def receive(self, message: str) -> dict[str, object]:
        if len(message) > MAX_FRAME_SIZE:
            return {"type": "field.error"}
        try:
            command = Command.model_validate_json(message)
        except ValidationError:
            return {"type": "field.error"}

        async def operation(context: AuthenticatedSession) -> dict[str, object]:
            return await self._execute(context, command)

        try:
            result = await self._sessions.execute(self._token, operation, read=True)
        except (RecordError, AccessError, IdentityError) as error:
            result = {"error": str(error)}
        return {"type": "field.ack", "requestId": str(command.requestId), **result}

    async def _execute(
        self, context: AuthenticatedSession, command: Command
    ) -> dict[str, object]:
        if command.type == "field.heartbeat":
            await self._editing.maintain(self._connection)
            return {}
        if command.addresses is not None:
            return await self._execute_batch(context, command)
        if command.address is None:
            return {"error": "Invalid field address"}
        address = command.address.address()
        return await self._execute_field(context, command, address)

    async def _execute_batch(
        self, context: AuthenticatedSession, command: Command
    ) -> dict[str, object]:
        if (
            command.address is not None
            or command.type not in {"field.watch", "field.unwatch"}
            or command.addresses is None
        ):
            return {"error": "Invalid subscription command"}
        addresses = tuple(row.address() for row in command.addresses)
        if command.type == "field.unwatch":
            for address in addresses:
                self._watched.pop(address.key, None)
            return {}
        if (
            len(set(self._watched) | {row.key for row in addresses})
            > MAX_WATCHED_FIELDS
        ):
            return {"error": "Too many field subscriptions"}
        snapshots = await self._editing.snapshots(
            context.user.id, addresses, values=False
        )
        self._subscribe(addresses, snapshots)
        return {"fields": list(snapshots)}

    async def _execute_field(
        self, context: AuthenticatedSession, command: Command, address: FieldAddress
    ) -> dict[str, object]:
        if command.type == "field.unwatch":
            self._watched.pop(address.key, None)
            return {}
        if (
            len(self._watched) >= MAX_WATCHED_FIELDS
            and address.key not in self._watched
        ):
            return {"error": "Too many field subscriptions"}
        if command.type != "field.watch":
            if command.token is None:
                return {"error": "Invalid editing token"}
            await self._editing.command(
                context.user.id,
                self._connection,
                address,
                str(command.token),
                command.type.removeprefix("field."),
            )
        snapshot = (
            await self._editing.snapshots(context.user.id, (address,), values=False)
        )[0]
        self._subscribe((address,), (snapshot,))
        return {"fields": [snapshot]}

    def _subscribe(
        self,
        addresses: tuple[FieldAddress, ...],
        snapshots: tuple[dict[str, object], ...],
    ) -> None:
        for address, snapshot in zip(addresses, snapshots, strict=True):
            if snapshot.get("unavailable"):
                self._watched.pop(address.key, None)
            else:
                self._watched[address.key] = address

    async def project(self, update: dict[str, object]) -> dict[str, object]:
        kind = update.get("type")
        if kind not in {
            "fields.changed",
            "records.changed",
            "resync",
            "metadata.changed",
        }:
            return update
        # Address notices contain no data. Every value is freshly ACL-projected
        # after the emitting transaction committed, and only for watched fields.
        snapshots: list[dict[str, object]] = []
        groups: dict[tuple[str, UUID], list[FieldAddress]] = {}
        for address in tuple(self._watched.values()):
            if not self._affected(address, update):
                continue
            groups.setdefault((address.object_key, address.record_id), []).append(
                address
            )
        for group in groups.values():
            addresses = tuple(group)
            try:
                # Authenticate once per record, project it once for all watched
                # fields. Presence changes never load relation values or calculations.
                async def operation(
                    context: AuthenticatedSession,
                    addresses: tuple[FieldAddress, ...] = addresses,
                ) -> tuple[dict[str, object], ...]:
                    return await self._editing.snapshots(
                        context.user.id, addresses, values=kind != "fields.changed"
                    )

                projected = await self._sessions.execute(
                    self._token, operation, read=True
                )
                self._subscribe(addresses, projected)
                snapshots.extend(projected)
            except (RecordError, AccessError, IdentityError):
                for address in addresses:
                    self._watched.pop(address.key, None)
                    snapshots.append(
                        {
                            "objectKey": address.object_key,
                            "recordId": str(address.record_id),
                            "fieldKey": address.field_key,
                            "unavailable": True,
                        }
                    )
        return {**update, "fields": snapshots}

    async def project_for_actor(
        self, actor: UUID, update: dict[str, object]
    ) -> dict[str, object]:
        """Project the bounded watch set inside the transport's fresh auth UoW."""
        if update.get("type") not in {
            "fields.changed",
            "records.changed",
            "resync",
            "metadata.changed",
        }:
            return update
        addresses = tuple(
            address
            for address in tuple(self._watched.values())
            if self._affected(address, update)
        )
        if not addresses:
            return {**update, "fields": []}
        projected = await self._editing.snapshots(
            actor, addresses, values=update.get("type") != "fields.changed"
        )
        self._subscribe(addresses, projected)
        return {**update, "fields": list(projected)}

    @staticmethod
    def _affected(address: FieldAddress, update: dict[str, object]) -> bool:
        if update.get("type") == "fields.changed":
            raw = update.get("fields")
            return isinstance(raw, list) and any(
                item
                == {
                    "objectKey": address.object_key,
                    "recordId": str(address.record_id),
                    "fieldKey": address.field_key,
                }
                for item in cast("list[object]", raw)
            )
        if update.get("type") == "records.changed":
            scopes = parse_record_scopes(update.get("records"))
            if scopes is not None:
                if address.object_key not in scopes:
                    return False
                ids = scopes[address.object_key]
                return ids is None or str(address.record_id) in ids
        return True

    async def close(self) -> None:
        await self._editing.maintain(self._connection, close=True)


def compact_field_records(frame: dict[str, object]) -> dict[str, object]:
    """Pack already-authorized field projections; never obtain additional data."""
    raw = frame.get("fields")
    if not isinstance(raw, list):
        return frame
    records: list[dict[str, object]] = []
    indices: dict[tuple[object, object], int] = {}
    fields: list[object] = []
    for item in cast("list[object]", raw):
        if not isinstance(item, dict):
            fields.append(item)
            continue
        snapshot = cast("dict[str, object]", item)
        record = snapshot.get("record")
        if not isinstance(record, dict):
            fields.append(snapshot)
            continue
        payload = cast("dict[str, object]", record)
        identity = (payload["objectKey"], payload["id"])
        if identity not in indices:
            indices[identity] = len(records)
            records.append(payload)
        fields.append(
            {
                **{key: value for key, value in snapshot.items() if key != "record"},
                "recordIndex": indices[identity],
            }
        )
    return {**frame, "fields": fields, "fieldRecords": records}
