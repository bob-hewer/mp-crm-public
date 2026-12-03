"""Authorized edit presence; field values are read through existing projections."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import PolicyConflictError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.self_profile import SelfProfile
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.records.codec import encode
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.field_editing import (
    OCCUPIED,
    FieldAddress,
    FieldEditor,
    FieldEditState,
    IFieldEditingRepository,
)
from mp_crm.records.models import FieldDefinition
from mp_crm.records.reader import RecordReader
from mp_crm.records.serialization import record_payload

LEASE_SECONDS = 90


class FieldEditing:
    def __init__(  # noqa: PLR0913 - Existing access owners and storage.
        self,
        uow: IUnitOfWork,
        repository: IFieldEditingRepository,
        authorization: RecordAuthorization,
        scope: RecordScope,
        queries: AuthorizedRecordQueries,
        accounts: IAccountRepository,
        administration: AdministrativeAuthorization,
        reader: RecordReader,
        relations: AuthorizedRelations,
        metadata: IAccessRepository,
        profiles: SelfProfile,
        users: UserReader,
    ) -> None:
        self._uow, self._repository = uow, repository
        self._authorization, self._scope, self._queries = authorization, scope, queries
        self._accounts, self._administration = accounts, administration
        self._reader = reader
        self._relations, self._metadata = relations, metadata
        self._profiles, self._users = profiles, users

    async def _record_decision(
        self,
        actor: UUID,
        address: FieldAddress,
        *,
        edit: bool,
        check_scope: bool = True,
    ) -> RecordDecision:
        capability = {"User": "users", "Group": "roles", "Role": "roles"}.get(
            address.object_key
        )
        if capability:
            own = address.object_key == "User" and actor == address.record_id
            if not own or (edit and address.field_key == "blockedAt"):
                await self._administration.require(
                    actor, capability, "update" if edit else "read"
                )
            return await self._authorization.resolve(
                actor, address.object_key, reference=True, self_profile=own
            )
        decision = await self._authorization.resolve(actor, address.object_key)
        if check_scope:
            if edit:
                await self._scope.require(decision, address.record_id, "update")
            else:
                # Presence checks row visibility without computing the record's
                # virtual values or reading relation membership.
                await self._queries.require_readable_anchors(
                    decision, (address.record_id,)
                )
        return decision

    @staticmethod
    def _readable_field(
        decision: RecordDecision, address: FieldAddress
    ) -> FieldDefinition | None:
        field = next(
            (
                field
                for field in decision.definition.fields
                if field.key == address.field_key
            ),
            None,
        )
        if field is None or field.archived or not field.api_read:
            return None
        # Identity routes keep their dedicated administration/self-profile contract.
        if address.object_key not in {
            "User",
            "Group",
            "Role",
        } and not decision.field_readable(address.field_key):
            return None
        return field

    async def _require(
        self,
        actor: UUID,
        address: FieldAddress,
        *,
        edit: bool,
        check_scope: bool = True,
    ) -> RecordDecision:
        decision = await self._record_decision(
            actor, address, edit=edit, check_scope=check_scope
        )
        field = self._readable_field(decision, address)
        if field is None:
            fail_value("Field is not readable")
        identity = address.object_key in {"User", "Group", "Role"}
        if edit and (
            (
                identity
                and not field.potentially_editable
                and not (
                    address.object_key == "User" and address.field_key == "blockedAt"
                )
            )
            or (
                not identity
                and not decision.field_writable(address.field_key, "update")
            )
        ):
            fail_value("Field is not editable")
        return decision

    async def command(
        self,
        actor: UUID,
        connection: UUID,
        address: FieldAddress,
        token: str,
        action: str,
    ) -> None:
        async def operation() -> None:
            await self._require(actor, address, edit=True)
            state = await self._repository.lock(address)
            state.expire()
            if action == "begin":
                await self._begin(actor, connection, state, token)
            else:
                self._finish(actor, connection, state, token, action)
            await self._repository.save(address, state)

        await self._uow.execute(operation, read=True)

    async def _begin(
        self, actor: UUID, connection: UUID, state: FieldEditState, token: str
    ) -> None:
        editor = state.editors.get(token)
        if token in state.revoked:
            fail_conflict(OCCUPIED)
        if state.exclusive and state.exclusive != token:
            fail_conflict(OCCUPIED)
        if editor is None:
            account = await self._accounts.get(actor)
            if account is None:
                fail_value("Account not found")
            state.ordinal += 1
            state.editors[token] = FieldEditor(
                actor,
                str(account.values.get("displayName") or actor),
                connection,
                state.ordinal,
                datetime.now(UTC) + timedelta(seconds=LEASE_SECONDS),
            )
        elif editor.actor_id != actor or editor.connection != connection:
            fail_conflict(OCCUPIED)

    @staticmethod
    def _finish(
        actor: UUID, connection: UUID, state: FieldEditState, token: str, action: str
    ) -> None:
        editor = state.editors.get(token)
        if (
            editor is None
            or editor.actor_id != actor
            or editor.connection != connection
        ):
            if action == "end":
                return
            fail_conflict(OCCUPIED)
        if action == "priority":
            first = min(state.editors, key=lambda key: state.editors[key].ordinal)
            if first != token:
                fail_conflict(OCCUPIED)
            state.revoked.update(
                {key: row.expires for key, row in state.editors.items() if key != token}
            )
            state.editors = {token: editor}
            state.exclusive = token
        elif action == "end":
            del state.editors[token]
            if state.exclusive == token:
                state.exclusive = None
        else:
            fail_value("Unknown editing command")

    async def snapshot(self, actor: UUID, address: FieldAddress) -> dict[str, object]:
        result = (await self.snapshots(actor, (address,)))[0]
        if result.get("unavailable"):
            fail_value("Field is not readable")
        return result

    async def value_snapshot(
        self,
        actor: UUID,
        address: FieldAddress,
        expected_version: int,
        *,
        model_revision: str,
        policy_revision: int,
    ) -> dict[str, object]:
        """Explicit complete relation value, without labels or virtual records.

        Presence subscriptions stay lightweight. Both ordinary forms and inline
        editors use this same authorized snapshot when a preview is incomplete.
        """

        async def operation() -> dict[str, object]:
            decision = await self._require(actor, address, edit=False)
            require_model_revision(decision, model_revision)
            if decision.policy.revision != policy_revision:
                raise PolicyConflictError
            field = decision.definition.field(address.field_key)
            if field.type not in {"relation", "relation_many"}:
                fail_value("Only relation fields have a membership snapshot")
            at_version = await self._queries.require_version(
                decision, address.record_id, expected_version
            )
            value = await self._relations.field_value(
                actor, address.object_key, address.record_id, address.field_key
            )
            await self._queries.require_version(
                decision, address.record_id, expected_version
            )
            return {
                "objectKey": address.object_key,
                "recordId": str(address.record_id),
                "fieldKey": address.field_key,
                "value": value,
                "atVersion": at_version,
                "modelRevision": decision.model_revision,
                "policyRevision": decision.policy.revision,
            }

        return await self._uow.execute(operation, read=True)

    async def snapshots(
        self, actor: UUID, addresses: tuple[FieldAddress, ...], *, values: bool = True
    ) -> tuple[dict[str, object], ...]:
        """One record projection per watched record, never per visible field."""

        async def operation() -> tuple[dict[str, object], ...]:
            groups: dict[tuple[str, UUID], list[FieldAddress]] = {}
            for address in addresses:
                groups.setdefault((address.object_key, address.record_id), []).append(
                    address
                )
            states = await self._repository.read_many(addresses)
            result: list[dict[str, object]] = []
            for group in groups.values():
                result.extend(
                    await self._project_record(
                        actor, tuple(group), states, values=values
                    )
                )
            projected = {
                (row["objectKey"], row["recordId"], row["fieldKey"]): row
                for row in result
            }
            return tuple(
                projected[
                    (address.object_key, str(address.record_id), address.field_key)
                ]
                for address in addresses
            )

        return await self._uow.execute(operation, read=True)

    async def _project_record(
        self,
        actor: UUID,
        addresses: tuple[FieldAddress, ...],
        states: dict[str, FieldEditState],
        *,
        values: bool,
    ) -> tuple[dict[str, object], ...]:
        address = addresses[0]
        decision = await self._record_decision(
            actor, address, edit=False, check_scope=not values
        )
        record = None
        if values:
            if address.object_key == "User":
                record = (
                    await self._profiles.project(actor)
                    if actor == address.record_id
                    else await self._users.get(actor, address.record_id)
                )
            elif address.object_key in {"Group", "Role"}:
                record = await self._reader.get(address.object_key, address.record_id)
            else:
                record = await self._queries.get(
                    actor, address.object_key, address.record_id
                )
        elif address.object_key in {"User", "Group", "Role"}:
            # Identity administration and own-profile authorization were checked
            # above; existence must still be checked for a presence-only watch.
            await self._reader.get(address.object_key, address.record_id)
        payload = record_payload(record) if record is not None else None
        snapshots: list[dict[str, object]] = []
        for address in addresses:
            field = self._readable_field(decision, address)
            if field is None:
                snapshots.append(
                    {
                        "objectKey": address.object_key,
                        "recordId": str(address.record_id),
                        "fieldKey": address.field_key,
                        "unavailable": True,
                    }
                )
                continue
            state = states.get(address.key, FieldEditState())
            state.expire()
            snapshot: dict[str, object] = {
                "objectKey": address.object_key,
                "recordId": str(address.record_id),
                "fieldKey": address.field_key,
                "generation": state.generation,
                "exclusive": state.exclusive,
                "revoked": list(state.revoked),
                "editors": [
                    {
                        "token": token,
                        "actorId": str(row.actor_id),
                        "label": row.label,
                        "ordinal": row.ordinal,
                    }
                    for token, row in state.editors.items()
                ],
            }
            if record is not None:
                snapshot["record"] = payload
                snapshot["value"] = (
                    await self._relations.field_value(
                        actor, address.object_key, address.record_id, address.field_key
                    )
                    if field.type in {"relation", "relation_many"}
                    else encode(record.values.get(address.field_key))
                )
            snapshots.append(snapshot)
        return tuple(snapshots)

    async def maintain(self, connection: UUID, *, close: bool = False) -> None:
        async def operation() -> None:
            for address in await self._repository.addresses(connection):
                state = await self._repository.lock(address)
                before = set(state.editors)
                state.expire()
                for token, editor in tuple(state.editors.items()):
                    if editor.connection == connection:
                        if close:
                            del state.editors[token]
                        else:
                            editor.expires = datetime.now(UTC) + timedelta(
                                seconds=LEASE_SECONDS
                            )
                if state.exclusive not in state.editors:
                    state.exclusive = None
                await self._repository.save(
                    address, state, notify=close or before != set(state.editors)
                )

        await self._uow.execute(operation, read=True)
