"""One-use invitations activate the existing metadata-backed User identity."""

from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from typing import Literal, Never, Protocol
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import PolicyState
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityConflictError, IdentityValidationError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.i_invitation_cipher import IInvitationCipher
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.identity.validation import (
    normalize_display_name,
    normalize_email,
    normalize_username,
    validate_password_confirmation,
)
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.serialization import record_payload
from mp_crm.records.writer import RecordWriter
from mp_crm.security.auth_tokens import create_token, token_digest, valid_token


@dataclass(frozen=True, slots=True)
class Invitation:
    user_id: UUID
    token_hash: bytes = field(repr=False)
    created_at: datetime
    expires_at: datetime
    consumed_at: datetime | None = None
    purpose: Literal["registration", "password_reset"] = "registration"
    credential_version: int | None = None
    encrypted_token: bytes | None = field(default=None, repr=False)


@dataclass(frozen=True, slots=True)
class InvitationGrant:
    user: RecordResult
    token: str = field(repr=False)
    expires_at: datetime


class IInvitationRepository(Protocol):
    async def insert(self, invitation: Invitation) -> None: ...
    async def for_user(self, user_id: UUID) -> Invitation | None: ...
    async def get(
        self,
        token_hash: bytes,
        *,
        purpose: Literal["registration", "password_reset"] = "registration",
    ) -> Invitation | None: ...
    async def consume(
        self,
        token_hash: bytes,
        now: datetime,
        *,
        purpose: Literal["registration", "password_reset"] = "registration",
    ) -> None: ...


def invitation_definition(definition: ObjectDefinition) -> ObjectDefinition:
    return replace(
        definition,
        fields=tuple(
            replace(item, editability="editable") if item.key == "username" else item
            for item in definition.fields
            if (item.potentially_editable or item.key == "username")
            and item.type not in {"relation", "relation_many", "attachments", "image"}
            and not item.archived
        ),
    )


class Invitations:
    def __init__(  # noqa: PLR0913 - Explicit transaction, identity, metadata and secret storage ports.
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        authorization: AdministrativeAuthorization,
        reader: RecordReader,
        writer: RecordWriter,
        credentials: ICredentialRepository,
        passwords: IPasswordHasher,
        repository: IInvitationRepository,
        clock: IClock,
        metadata: IAccessRepository,
        cipher: IInvitationCipher,
    ) -> None:
        self._uow, self._accounts, self._authorization = uow, accounts, authorization
        self._reader, self._writer, self._credentials = reader, writer, credentials
        self._passwords, self._repository, self._clock = passwords, repository, clock
        self._metadata = metadata
        self._cipher = cipher

    async def create(
        self,
        actor: UUID,
        email: str,
        values: dict[str, object],
        *,
        title_locale: str = "en",
        record_id: UUID | None = None,
    ) -> InvitationGrant:
        email = normalize_email(email)

        async def operation() -> InvitationGrant:
            await self._authorization.require(actor, "users", "create")
            await self._accounts.lock_administration()
            definition = await self._metadata.definition("User")
            self._validate_values(definition, values)
            if "username" in values:
                values["username"] = normalize_username(values["username"])
            user = await self._writer.create(
                "User",
                {**values, "email": email},
                actor_id=actor,
                required_fields=frozenset({"email"}),
                title_locale=title_locale,
                record_id=record_id,
            )
            now, token = self._clock.now(), create_token()
            invitation = Invitation(
                user.id,
                token_digest(token),
                now,
                now + timedelta(days=1),
                encrypted_token=self._cipher.seal(token),
            )
            await self._repository.insert(invitation)
            return InvitationGrant(user, token, invitation.expires_at)

        return await self._uow.execute(operation)

    async def info(self, actor: UUID, user_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(actor, "users", "update")
            await self._accounts.lock_administration()
            user = await self._accounts.get(user_id)
            if user is None:
                message = "Пользователь недоступен"
                raise IdentityValidationError(message)
            blocked = blocked_at(user) is not None
            if blocked or await self._credentials.get_hash(user_id) is not None:
                return {"status": "blocked" if blocked else "activated"}
            invitation = await self._repository.for_user(user_id)
            if invitation is None:
                return {"status": "missing"}
            if invitation.consumed_at is not None:
                return {"status": "used"}
            if invitation.expires_at <= self._clock.now():
                return {
                    "status": "expired",
                    "expiresAt": invitation.expires_at.isoformat(),
                }
            if invitation.encrypted_token is None:
                return {"status": "unavailable"}
            token = self._cipher.open(invitation.encrypted_token)
            if token_digest(token) != invitation.token_hash:
                message = "Сохраненная ссылка не соответствует приглашению"
                raise IdentityValidationError(message)
            return {
                "status": "active",
                "token": token,
                "expiresAt": invitation.expires_at.isoformat(),
            }

        return await self._uow.execute(operation)

    async def renew(
        self, actor: UUID, user_id: UUID, expected_version: int
    ) -> InvitationGrant:
        async def operation() -> InvitationGrant:
            await self._authorization.require(actor, "users", "update")
            await self._accounts.lock_administration()
            user = await self._accounts.get(user_id)
            if (
                user is None
                or blocked_at(user) is not None
                or await self._credentials.get_hash(user_id) is not None
            ):
                message = (
                    "Приглашение можно обновить только "
                    "для ожидающего регистрации пользователя"
                )
                raise IdentityValidationError(message)
            if user.version != expected_version:
                message = "User version conflict"
                raise IdentityConflictError(message)
            now, token = self._clock.now(), create_token()
            invitation = Invitation(
                user.id,
                token_digest(token),
                now,
                now + timedelta(days=1),
                encrypted_token=self._cipher.seal(token),
            )
            await self._repository.insert(invitation)
            return InvitationGrant(user, token, invitation.expires_at)

        return await self._uow.execute(operation)

    @staticmethod
    def _validate_values(
        definition: ObjectDefinition, values: dict[str, object]
    ) -> None:
        allowed = {item.key for item in invitation_definition(definition).fields}
        if set(values) - allowed:
            message = "Приглашение содержит недоступные поля профиля"
            raise IdentityValidationError(message)

    async def _pending(self, token: str) -> tuple[Invitation, RecordResult]:
        if not valid_token(token):
            self._invalid()
        await self._accounts.lock_administration()
        invitation = await self._repository.get(token_digest(token))
        if (
            invitation is None
            or invitation.consumed_at is not None
            or invitation.expires_at <= self._clock.now()
        ):
            self._invalid()
        user = await self._accounts.get(invitation.user_id)
        if (
            user is None
            or blocked_at(user) is not None
            or await self._credentials.get_hash(invitation.user_id) is not None
        ):
            self._invalid()
        return invitation, user

    @staticmethod
    def _invalid() -> Never:
        message = "Приглашение недействительно или срок ссылки истек"
        raise IdentityValidationError(message)

    async def preview(self, token: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            invitation, user = await self._pending(token)
            source = await self._metadata.definition("User")
            editable = invitation_definition(source)
            definition = replace(
                editable,
                fields=(
                    *(
                        replace(
                            item,
                            required=True,
                            config={**item.config, "minLength": 8, "maxLength": 254},
                        )
                        if item.key == "username"
                        else item
                        for item in editable.fields
                    ),
                    *(item for item in source.fields if item.key == "email"),
                ),
            )
            keys = {item.key for item in definition.fields}
            return {
                "metadata": AuthorizedMetadata.project(
                    RecordDecision(
                        definition,
                        PolicyState(0, ()),
                        administrator=True,
                    )
                ),
                "user": record_payload(
                    replace(
                        user,
                        values={
                            key: value
                            for key, value in user.values.items()
                            if key in keys
                        },
                    )
                ),
                "expiresAt": invitation.expires_at.isoformat(),
            }

        return await self._uow.execute(operation)

    async def accept(
        self,
        token: str,
        expected_version: int,
        values: dict[str, object],
        password: str,
        password_confirmation: str,
    ) -> RecordResult:
        validate_password_confirmation(password, password_confirmation)
        values["username"] = normalize_username(values.get("username"))
        await self._uow.execute(lambda: self._pending(token))
        # Argon2 work precedes the transaction; activation and consumption are atomic.
        password_hash = await self._passwords.hash(password)

        async def operation() -> RecordResult:
            invitation, user = await self._pending(token)
            if user.version != expected_version:
                message = "Данные профиля изменились; обновите приглашение"
                raise IdentityConflictError(message)
            self._validate_values(await self._metadata.definition("User"), values)
            values["displayName"] = normalize_display_name(
                values.get("displayName", user.values.get("displayName"))
            )
            updated = await self._writer.update(
                "User", user.id, user.version, values, actor_id=user.id
            )
            await self._credentials.insert(user.id, password_hash)
            await self._repository.consume(invitation.token_hash, self._clock.now())
            return updated

        return await self._uow.execute(operation)
