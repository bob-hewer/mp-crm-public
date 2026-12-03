"""Administrator-issued recovery links do not change credentials until redeemed."""

from dataclasses import replace
from datetime import timedelta
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import PolicyState
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import (
    IdentityAccessDeniedError,
    IdentityConflictError,
    IdentityNotFoundError,
    IdentityValidationError,
)
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.invitations import (
    IInvitationRepository,
    Invitation,
    InvitationGrant,
)
from mp_crm.core.identity.user_state import (
    blocked_at,
    credential_version,
    is_administrator,
)
from mp_crm.core.identity.validation import (
    normalize_username,
    validate_password_confirmation,
    validate_version,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.serialization import record_payload
from mp_crm.security.auth_tokens import create_token, token_digest, valid_token


class PasswordReset:
    def __init__(  # noqa: PLR0913 - Recovery composes existing identity, authorization and secret-storage ports.
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        authorization: AdministrativeAuthorization,
        credentials: ICredentialRepository,
        passwords: IPasswordHasher,
        repository: IInvitationRepository,
        clock: IClock,
        metadata: IAccessRepository,
    ) -> None:
        self._uow, self._accounts, self._authorization = uow, accounts, authorization
        self._credentials, self._passwords = credentials, passwords
        self._repository, self._clock = repository, clock
        self._metadata = metadata

    async def create(
        self, actor: UUID, user_id: UUID, expected_version: int
    ) -> InvitationGrant:
        validate_version(expected_version)

        async def operation() -> InvitationGrant:
            await self._accounts.lock_administration()
            await self._authorization.require(actor, "users", "update")
            user = await self._accounts.get(user_id)
            if user is None:
                raise IdentityNotFoundError
            if is_administrator(user):
                administrator = await self._accounts.get(actor)
                if administrator is None or not is_administrator(administrator):
                    raise IdentityAccessDeniedError
            if user.version != expected_version:
                message = "User version conflict"
                raise IdentityConflictError(message)
            if (
                blocked_at(user) is not None
                or await self._credentials.get_hash(user.id) is None
            ):
                message = (
                    "Сброс пароля доступен для активированной "  # noqa: RUF001 - Russian public message.
                    "незаблокированной учетной записи"
                )
                raise IdentityValidationError(message)
            now, token = self._clock.now(), create_token()
            invitation = Invitation(
                user.id,
                token_digest(token),
                now,
                now + timedelta(days=1),
                purpose="password_reset",
                credential_version=credential_version(user),
            )
            await self._repository.insert(invitation)
            return InvitationGrant(user, token, invitation.expires_at)

        return await self._uow.execute(operation)

    async def _pending(self, token: str) -> tuple[Invitation, RecordResult]:
        message = "Ссылка сброса пароля недействительна или срок ссылки истек"  # noqa: RUF001 - Russian public message.
        if not valid_token(token):
            raise IdentityValidationError(message)
        await self._accounts.lock_administration()
        invitation = await self._repository.get(
            token_digest(token), purpose="password_reset"
        )
        if (
            invitation is None
            or invitation.consumed_at is not None
            or invitation.expires_at <= self._clock.now()
        ):
            raise IdentityValidationError(message)
        user = await self._accounts.get(invitation.user_id)
        if (
            user is None
            or blocked_at(user) is not None
            or credential_version(user) != invitation.credential_version
            or await self._credentials.get_hash(user.id) is None
        ):
            raise IdentityValidationError(message)
        return invitation, user

    async def preview(self, token: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            invitation, user = await self._pending(token)
            source = await self._metadata.definition("User")
            username = source.field("username")
            definition = replace(
                source,
                title_field="username",
                fields=(
                    replace(
                        username,
                        editability="editable",
                        required=True,
                        config={**username.config, "minLength": 8, "maxLength": 254},
                    ),
                ),
            )
            return {
                "expiresAt": invitation.expires_at.isoformat(),
                "metadata": AuthorizedMetadata.project(
                    RecordDecision(definition, PolicyState(0, ()), administrator=True)
                ),
                "user": record_payload(
                    replace(user, values={"username": user.values.get("username")})
                ),
            }

        return await self._uow.execute(operation)

    async def accept(
        self, token: str, password: str, confirmation: str, username: str
    ) -> None:
        validate_password_confirmation(password, confirmation)
        username = normalize_username(username)
        await self._uow.execute(lambda: self._pending(token))
        encoded = await self._passwords.hash(password)

        async def operation() -> None:
            invitation, user = await self._pending(token)
            await self._accounts.replace_password(
                user, encoded, actor_id=user.id, username=username
            )
            await self._repository.consume(
                invitation.token_hash, self._clock.now(), purpose="password_reset"
            )

        await self._uow.execute(operation)
