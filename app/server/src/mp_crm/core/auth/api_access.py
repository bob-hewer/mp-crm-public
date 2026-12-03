"""Validate bearer credentials and execute under the normal actor ACL and UoW."""

from collections.abc import Awaitable, Callable
from typing import TypeVar
from uuid import UUID

from mp_crm.core.auth.errors import ApiAuthenticationRequiredError
from mp_crm.core.auth.external_projection import external_projection
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_api_credential_repository import IApiCredentialRepository
from mp_crm.core.identity.user_state import account_type, blocked_at
from mp_crm.security.api_tokens import api_token_digest, valid_api_token

T = TypeVar("T")


class ApiAccess:
    def __init__(
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        credentials: IApiCredentialRepository,
    ) -> None:
        self._uow, self._accounts, self._credentials = uow, accounts, credentials

    async def execute_actor(
        self,
        token: str | None,
        operation: Callable[[UUID], Awaitable[T]],
        *,
        read: bool = False,
    ) -> T:
        if token is None or not valid_api_token(token):
            raise ApiAuthenticationRequiredError
        digest = api_token_digest(token)

        async def protected() -> T:
            # The common shared/exclusive IAM fence orders revoke/block/rotation
            # against in-flight authorized operations, including their commit.
            await self._accounts.lock_administration()
            credential = await self._credentials.find(digest)
            if credential is None or credential.revoked_at is not None:
                raise ApiAuthenticationRequiredError
            user = await self._accounts.get(credential.user_id)
            if (
                user is None
                or user.deleted_at is not None
                or account_type(user) != "integration"
                or blocked_at(user) is not None
            ):
                raise ApiAuthenticationRequiredError
            with actor_context(user.id), external_projection():
                return await operation(user.id)

        return await self._uow.execute(protected, read=read)
