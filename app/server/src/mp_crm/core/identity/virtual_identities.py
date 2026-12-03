"""Manage virtual User identities independently of their private API credentials."""

from uuid import UUID, uuid4

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import (
    IdentityConflictError,
    IdentityNotFoundError,
    IdentityValidationError,
)
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_api_credential_repository import IApiCredentialRepository
from mp_crm.core.identity.user_state import account_type, blocked_at
from mp_crm.core.identity.validation import normalize_display_name, validate_version
from mp_crm.core.identity.virtual_identity_models import (
    SYSTEM_USER_ID,
    ApiCredential,
    IntegrationGrant,
    IntegrationIdentity,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.security.api_tokens import api_token_digest, create_api_token


def generated_avatar(user_id: UUID) -> str:
    return f"/api/iam/integrations/{user_id}/avatar.svg"


class VirtualIdentities:
    def __init__(  # noqa: PLR0913 - existing identity and access owners
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        authorization: AdministrativeAuthorization,
        reader: RecordReader,
        writer: RecordWriter,
        keys: IApiCredentialRepository,
        policies: IAccessRepository,
        clock: IClock,
    ) -> None:
        self._uow, self._accounts, self._authorization = uow, accounts, authorization
        self._reader, self._writer, self._keys = reader, writer, keys
        self._policies, self._clock = policies, clock

    async def ensure_system(self) -> RecordResult:
        async def operation() -> RecordResult:
            await self._accounts.lock_administration()
            current = await self._accounts.get(SYSTEM_USER_ID)
            if current is not None:
                if (
                    account_type(current) != "system"
                    or current.values.get("displayName") != "System"
                    or current.values.get("isSystemAdministrator") is not True
                    or blocked_at(current) is not None
                ):
                    message = "System identity is incompatible"
                    raise IdentityConflictError(message)
                return current
            return await self._writer.create(
                "User",
                {
                    "email": "system@virtual.invalid",
                    "displayName": "System",
                    "isSystemAdministrator": True,
                    "accountType": "system",
                    "generatedAvatar": generated_avatar(SYSTEM_USER_ID),
                },
                record_id=SYSTEM_USER_ID,
            )

        return await self._uow.execute(operation)

    async def _identity(self, user: RecordResult) -> IntegrationIdentity:
        return IntegrationIdentity(
            user,
            await self._keys.get(user.id),
            await self._policies.bindings("user_role", user.id),
            await self._policies.member_groups(user.id),
        )

    async def _require_integration(
        self, user_id: UUID, expected: int | None = None
    ) -> RecordResult:
        user = await self._accounts.get(user_id)
        if user is None or account_type(user) != "integration":
            raise IdentityNotFoundError
        if expected is not None and user.version != expected:
            message = "Integration version conflict"
            raise IdentityConflictError(message)
        return user

    async def list(
        self,
        actor: UUID,
        *,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
    ) -> list[IntegrationIdentity]:
        maximum_limit = 100
        if (
            type(limit) is not int
            or not 1 <= limit <= maximum_limit
            or type(offset) is not int
            or offset < 0
        ):
            message = "Invalid pagination"
            raise IdentityValidationError(message)

        async def operation() -> list[IntegrationIdentity]:
            await self._authorization.require(actor, "apiKeys", "read")
            users = await self._reader.list(
                "User",
                limit,
                offset,
                filters=[{"field": "accountType", "op": "eq", "value": "integration"}],
                sort_field="displayName",
                search=search,
            )
            ids = tuple(user.id for user in users)
            credentials = await self._keys.get_many(ids)
            roles = await self._policies.bindings_many("user_role", ids)
            groups = await self._policies.bindings_many(
                "group_member", ids, reverse=True
            )
            return [
                IntegrationIdentity(
                    user, credentials.get(user.id), roles[user.id], groups[user.id]
                )
                for user in users
            ]

        return await self._uow.execute(operation, read=True)

    async def get(self, actor: UUID, user_id: UUID) -> IntegrationIdentity:
        async def operation() -> IntegrationIdentity:
            await self._authorization.require(actor, "apiKeys", "read")
            return await self._identity(await self._require_integration(user_id))

        return await self._uow.execute(operation, read=True)

    async def _set_access(
        self,
        actor: UUID,
        user: RecordResult,
        roles: tuple[UUID, ...],
        groups: tuple[UUID, ...],
    ) -> None:
        if (
            len(groups) > 1
            or len(set(roles)) != len(roles)
            or len(set(groups)) != len(groups)
        ):
            message = "An integration may have one base group and distinct roles"
            raise IdentityValidationError(message)
        current_roles = await self._policies.bindings("user_role", user.id)
        current_groups = await self._policies.member_groups(user.id)
        if set(current_roles) == set(roles) and set(current_groups) == set(groups):
            return
        await self._authorization.require(actor, "roles", "update")
        for role in roles:
            await self._reader.get("Role", role)
        for group in groups:
            await self._reader.get("Group", group)
        changed = False
        for role in set(current_roles) | set(roles):
            changed |= await self._policies.set_binding(
                "user_role", user.id, role, enabled=role in roles
            )
        for group in set(current_groups) | set(groups):
            changed |= await self._policies.set_binding(
                "group_member", group, user.id, enabled=group in groups
            )
        if changed:
            await self._policies.advance_revision()

    async def _issue(self, user: RecordResult) -> IntegrationGrant:
        if blocked_at(user) is not None:
            message = "A blocked integration cannot receive a key"
            raise IdentityConflictError(message)
        token = create_api_token()
        await self._keys.replace(
            ApiCredential(
                user.id, api_token_digest(token), token[:15], self._clock.now()
            )
        )
        return IntegrationGrant(await self._identity(user), token)

    async def create(
        self,
        actor: UUID,
        *,
        display_name: str,
        role_ids: tuple[UUID, ...] = (),
        group_ids: tuple[UUID, ...] = (),
    ) -> IntegrationGrant:
        name = normalize_display_name(display_name)

        async def operation() -> IntegrationGrant:
            await self._accounts.lock_administration()
            await self._authorization.require(actor, "apiKeys", "create")
            user_id = uuid4()
            user = await self._writer.create(
                "User",
                {
                    "email": f"{user_id}@virtual.invalid",
                    "displayName": name,
                    "isSystemAdministrator": False,
                    "accountType": "integration",
                    "generatedAvatar": generated_avatar(user_id),
                },
                actor_id=actor,
                record_id=user_id,
            )
            await self._set_access(actor, user, role_ids, group_ids)
            return await self._issue(user)

        return await self._uow.execute(operation)

    async def update(  # noqa: PLR0913 - versioned identity profile and access assignments
        self,
        actor: UUID,
        user_id: UUID,
        expected_version: int,
        *,
        display_name: str,
        role_ids: tuple[UUID, ...],
        group_ids: tuple[UUID, ...],
    ) -> IntegrationIdentity:
        validate_version(expected_version)
        name = normalize_display_name(display_name)

        async def operation() -> IntegrationIdentity:
            await self._accounts.lock_administration()
            await self._authorization.require(actor, "apiKeys", "update")
            user = await self._require_integration(user_id, expected_version)
            updated = await self._writer.update(
                "User",
                user.id,
                user.version,
                {"displayName": name},
                force_version_bump=True,
                actor_id=actor,
            )
            await self._set_access(actor, updated, role_ids, group_ids)
            return await self._identity(updated)

        return await self._uow.execute(operation)

    async def set_blocked(
        self, actor: UUID, user_id: UUID, expected_version: int, *, blocked: bool
    ) -> IntegrationIdentity:
        validate_version(expected_version)

        if type(blocked) is not bool:
            message = "blocked must be boolean"
            raise IdentityValidationError(message)

        async def operation() -> IntegrationIdentity:
            await self._accounts.lock_administration()
            await self._authorization.require(actor, "apiKeys", "update")
            user = await self._require_integration(user_id, expected_version)
            updated = await self._accounts.set_blocked(
                user, blocked=blocked, actor_id=actor
            )
            if blocked:
                await self._keys.revoke(user.id, self._clock.now())
            return await self._identity(updated)

        return await self._uow.execute(operation)

    async def rotate_key(self, actor: UUID, user_id: UUID) -> IntegrationGrant:
        async def operation() -> IntegrationGrant:
            await self._accounts.lock_administration()
            await self._authorization.require(actor, "apiKeys", "update")
            return await self._issue(await self._require_integration(user_id))

        return await self._uow.execute(operation)

    async def revoke_key(self, actor: UUID, user_id: UUID) -> IntegrationIdentity:
        async def operation() -> IntegrationIdentity:
            await self._accounts.lock_administration()
            await self._authorization.require(actor, "apiKeys", "update")
            user = await self._require_integration(user_id)
            await self._keys.revoke(user.id, self._clock.now())
            return await self._identity(user)

        return await self._uow.execute(operation)
