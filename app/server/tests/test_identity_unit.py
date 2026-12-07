"""Account policy unit tests; persistence is fake, Argon2 is real."""

from __future__ import annotations

import asyncio
from dataclasses import fields, replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Unpack
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from argon2 import Type, extract_parameters

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import PolicyState
from mp_crm.core.access.operation_state import AccessOperationState
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.errors import (
    IdentityAccessDeniedError,
    IdentityConflictError,
    IdentityValidationError,
)
from mp_crm.core.identity.models import AccountCredentials
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.core.identity.user_state import account_email, is_administrator
from mp_crm.core.identity.validation import (
    normalize_display_name,
    normalize_email,
    normalize_identifier,
    validate_password,
    validate_version,
)
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.models import RecordResult
from mp_crm.security.argon2_password_hasher import Argon2PasswordHasher

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.identity.i_account_repository import AccountCreationOptions


if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

EXPECTED_MEMORY_KIB = 19_456
EXPECTED_TIME_COST = 2


def password_value() -> str:
    return "  correct horse battery staple  "


class DirectUnitOfWork:
    """Only exercises orchestration; real rollback is checked in PostgreSQL tests."""

    async def execute[T](
        self, operation: Callable[[], Awaitable[T]], *, read: bool = False
    ) -> T:
        del read
        return await operation()


class FakeAccounts:
    def __init__(self) -> None:
        self.users: dict[UUID, RecordResult] = {}
        self.hashes: dict[UUID, str] = {}

    async def lock_administration(self) -> None:
        return

    async def get(self, user_id: UUID) -> RecordResult | None:
        return self.users.get(user_id)

    async def list(
        self, limit: int, offset: int, *, search: str | None = None
    ) -> list[RecordResult]:
        result = sorted(
            self.users.values(),
            key=lambda user: (str(user.values["displayName"]), user.id),
        )
        if search:
            result = [
                user
                for user in result
                if search.casefold() in str(user.values["displayName"]).casefold()
                or search.casefold() in account_email(user).casefold()
            ]
        return result[offset : offset + limit]

    async def get_credentials(self, email: str) -> AccountCredentials | None:
        user = next(
            (user for user in self.users.values() if account_email(user) == email),
            None,
        )
        return None if user is None else AccountCredentials(user, self.hashes[user.id])

    async def get_administrators(self) -> list[RecordResult]:
        return [user for user in self.users.values() if is_administrator(user)]

    async def create(
        self,
        email: str,
        display_name: str,
        password_hash: str,
        **options: Unpack[AccountCreationOptions],
    ) -> RecordResult:
        if any(account_email(user) == email for user in self.users.values()):
            message = "Account already exists"
            raise IdentityConflictError(message)
        now = datetime.now(UTC)
        username = options.get("username")
        user = RecordResult(
            "User",
            uuid4(),
            1,
            now,
            now,
            None,
            {
                "email": email,
                **({"username": username} if username is not None else {}),
                "displayName": display_name,
                "isSystemAdministrator": options["administrator"],
                "blockedAt": None,
                "credentialVersion": 1,
            },
            created_by=options.get("actor_id"),
            updated_by=options.get("actor_id"),
        )
        self.users[user.id] = user
        self.hashes[user.id] = password_hash
        return user

    async def set_blocked(
        self, user: RecordResult, *, blocked: bool, actor_id: UUID
    ) -> RecordResult:
        now = datetime.now(UTC)
        updated = replace(
            user,
            values=user.values | {"blockedAt": now if blocked else None},
            updated_at=now,
            version=user.version + 1,
            updated_by=actor_id,
        )
        self.users[user.id] = updated
        return updated

    async def replace_password(
        self,
        user: RecordResult,
        password_hash: str,
        *,
        actor_id: UUID,
        username: str | None = None,
    ) -> RecordResult:
        updated = replace(
            user,
            updated_at=datetime.now(UTC),
            version=user.version + 1,
            updated_by=actor_id,
            values={
                **user.values,
                **({"username": username} if username is not None else {}),
            },
        )
        self.users[user.id] = updated
        self.hashes[user.id] = password_hash
        return updated


def _services() -> tuple[
    FakeAccounts,
    BootstrapAdministrator,
    UserAdministration,
    UserReader,
    CredentialVerifier,
]:
    accounts = FakeAccounts()
    uow = DirectUnitOfWork()
    passwords = Argon2PasswordHasher()
    policies = AsyncMock(spec=IAccessRepository)
    policies.operation_state.side_effect = AccessOperationState
    policies.effective_policy.return_value = PolicyState(1, ())
    authorization = AdministrativeAuthorization(accounts, policies)
    editing = AsyncMock(spec=RecordEditGate)

    async def prepare(
        _actor: UUID | None,
        _record: RecordResult,
        _values: dict[str, object],
        expected: int,
    ) -> int:
        return expected

    editing.prepare.side_effect = prepare
    return (
        accounts,
        BootstrapAdministrator(uow, accounts, passwords),
        UserAdministration(uow, accounts, passwords, authorization, editing),
        UserReader(
            uow, accounts, authorization, RecordAuthorization(accounts, policies)
        ),
        CredentialVerifier(uow, accounts, passwords),
    )


def test_identity_normalization_preserves_password() -> None:
    assert normalize_email("  Admin@Example.COM  ") == "admin@example.com"
    assert (
        normalize_email(" USER@XN--BCHER-KVA.Example.COM ")
        == "user@xn--bcher-kva.example.com"
    )
    assert normalize_display_name("  Дмитрий  ") == "Дмитрий"
    validate_password(password_value())
    assert password_value().startswith("  ")


@pytest.mark.parametrize(
    "value",
    [
        "",
        "missing-at",
        ".a@example.com",
        "a..b@example.com",
        "a@-example.com",
        "a@example",
        "a b@example.com",
    ],
)
def test_identity_invalid_email(value: str) -> None:
    with pytest.raises(IdentityValidationError):
        normalize_email(value)


def test_new_email_keeps_the_254_character_address_limit() -> None:
    address = "a" * 242 + "@example.com"
    assert normalize_email(address) == address
    with pytest.raises(IdentityValidationError):
        normalize_email("a" + address)


@pytest.mark.parametrize(
    "address",
    [
        "user@example.test",
        "user@example.local",
        "user@xn--a.example.com",
        "user@ab--cd.example.com",
    ],
)
def test_new_email_policy_does_not_change_legacy_lookup(address: str) -> None:
    with pytest.raises(IdentityValidationError):
        normalize_email(address)
    assert normalize_identifier(f" {address.upper()} ") == address


@pytest.mark.parametrize("value", ["", "short", "x" * 1025, "\ud800" * 14])
def test_identity_invalid_new_password(value: str) -> None:
    with pytest.raises(IdentityValidationError):
        validate_password(value)


@pytest.mark.parametrize("value", [0, -1, True])
def test_identity_invalid_version(value: int) -> None:
    with pytest.raises(IdentityValidationError):
        validate_version(value)


def test_argon2_roundtrip_and_salt() -> None:
    async def scenario() -> None:
        hasher = Argon2PasswordHasher()
        first = await hasher.hash(password_value())
        second = await hasher.hash(password_value())
        assert first != second
        assert password_value() not in first
        parameters = extract_parameters(first)
        assert parameters.type is Type.ID
        assert parameters.memory_cost == EXPECTED_MEMORY_KIB
        assert parameters.time_cost == EXPECTED_TIME_COST
        assert parameters.parallelism == 1
        assert await hasher.verify(password_value(), first)
        assert not await hasher.verify(password_value().strip(), first)
        assert not await hasher.verify(password_value() + "x", first)
        assert not await hasher.verify(password_value(), "malformed")
        assert not await hasher.verify(
            password_value(),
            first.replace("m=19456", "m=999999999"),
        )

    asyncio.run(scenario())


def test_bootstrap_does_not_reset_or_promote() -> None:
    async def scenario() -> None:
        accounts, bootstrap, _, _, verifier = _services()
        first = await bootstrap.execute(
            email="admin@example.com",
            display_name="Owner",
            password=password_value(),
        )
        repeated = await bootstrap.execute(
            email=" ADMIN@example.com ",
            display_name="Changed",
            password=password_value() + "new",
        )
        assert first.created is True
        assert repeated.created is False
        assert repeated.user == first.user
        assert (
            await verifier.verify("admin@example.com", password_value()) == first.user
        )
        assert (
            await verifier.verify("admin@example.com", password_value() + "new") is None
        )
        with pytest.raises(IdentityConflictError):
            await bootstrap.execute(
                email="other@example.com",
                display_name="Other",
                password=password_value(),
            )
        assert len(accounts.users) == 1

        accounts, bootstrap, _, _, _ = _services()
        regular = await accounts.create(
            "regular@example.com",
            "Regular",
            "test-hash",
            administrator=False,
        )
        with pytest.raises(IdentityConflictError):
            await bootstrap.execute(
                email=account_email(regular),
                display_name="Owner",
                password=password_value(),
            )
        assert is_administrator(accounts.users[regular.id]) is False

    asyncio.run(scenario())


def test_users_public_reads_blocking_and_versions() -> None:
    async def scenario() -> None:
        _, bootstrap, writer, reader, verifier = _services()
        admin = (
            await bootstrap.execute(
                email="admin@example.com",
                display_name="Owner",
                password=password_value(),
            )
        ).user
        user = await writer.create(
            admin.id,
            email=" Music@Example.com ",
            display_name=" Musician ",
            password=password_value(),
        )
        assert account_email(user) == "music@example.com"
        assert user.values["displayName"] == "Musician"
        assert not is_administrator(user)
        assert user.version == 1
        public_keys = {field.name for field in fields(user)}
        assert "password_hash" not in public_keys
        assert "password" not in public_keys
        assert password_value() not in repr(user)
        assert await reader.get(admin.id, user.id) == user
        assert await verifier.verify(account_email(user), password_value()) == user
        with pytest.raises(IdentityAccessDeniedError):
            await reader.list(user.id)
        with pytest.raises(IdentityAccessDeniedError):
            await writer.create(
                user.id,
                email="forbidden@example.com",
                display_name="No",
                password=password_value(),
            )
        blocked = await writer.set_blocked(
            admin.id,
            user.id,
            user.version,
            blocked=True,
        )
        assert blocked.version == user.version + 1
        assert await verifier.verify(account_email(user), password_value()) is None
        assert (
            await writer.set_blocked(
                admin.id,
                user.id,
                blocked.version,
                blocked=True,
            )
            == blocked
        )
        with pytest.raises(IdentityConflictError):
            await writer.set_blocked(admin.id, user.id, user.version, blocked=True)
        with pytest.raises(IdentityConflictError):
            await writer.set_blocked(admin.id, admin.id, admin.version, blocked=True)
        restored = await writer.set_blocked(
            admin.id,
            user.id,
            blocked.version,
            blocked=False,
        )
        assert await verifier.verify(account_email(user), password_value()) == restored

    asyncio.run(scenario())


def test_password_reset_and_credentials_redaction() -> None:
    async def scenario() -> None:
        accounts, bootstrap, writer, _, verifier = _services()
        admin = (
            await bootstrap.execute(
                email="admin@example.com",
                display_name="Owner",
                password=password_value(),
            )
        ).user
        user = await writer.create(
            admin.id,
            email="user@example.com",
            display_name="RecordResult",
            password=password_value(),
        )
        with pytest.raises(IdentityConflictError):
            await writer.create(
                admin.id,
                email="USER@example.com",
                display_name="Duplicate",
                password=password_value(),
            )
        updated = await writer.reset_password(
            admin.id,
            user.id,
            user.version,
            password=password_value() + "new",
        )
        assert updated.version == user.version + 1
        assert await verifier.verify(account_email(user), password_value()) is None
        assert (
            await verifier.verify(account_email(user), password_value() + "new")
        ) == updated
        credentials = await accounts.get_credentials(account_email(user))
        assert credentials is not None
        assert credentials.password_hash not in repr(credentials)
        assert await verifier.verify("missing@example.com", password_value()) is None
        assert await verifier.verify("invalid-email", password_value()) is None
        assert await verifier.verify(account_email(user), "x" * 1025) is None

    asyncio.run(scenario())


def test_blocked_or_missing_administrator_cannot_use_account_services() -> None:
    async def scenario() -> None:
        accounts, bootstrap, writer, reader, _ = _services()
        result = await bootstrap.execute(
            email="admin@example.com", display_name="Owner", password=password_value()
        )
        admin = result.user
        accounts.users[admin.id] = replace(
            admin,
            values=admin.values | {"blockedAt": datetime.now(UTC)},
        )
        with pytest.raises(IdentityAccessDeniedError):
            await reader.list(admin.id)
        with pytest.raises(IdentityAccessDeniedError):
            await writer.create(
                admin.id,
                email="user@example.com",
                display_name="RecordResult",
                password=password_value(),
            )
        with pytest.raises(IdentityAccessDeniedError):
            await reader.list(uuid4())

    asyncio.run(scenario())


def test_credential_verifier_rechecks_changes_during_password_work() -> None:
    async def scenario() -> None:
        accounts, bootstrap, _, _, _ = _services()
        user = (
            await bootstrap.execute(
                email="admin@example.com",
                display_name="Owner",
                password=password_value(),
            )
        ).user
        real = Argon2PasswordHasher()

        class ChangingHasher:
            async def hash(self, password: str) -> str:
                return await real.hash(password)

            async def verify(self, password: str, encoded_hash: str) -> bool:
                verified = await real.verify(password, encoded_hash)
                accounts.users[user.id] = replace(
                    user,
                    version=user.version + 1,
                    values=user.values | {"blockedAt": datetime.now(UTC)},
                )
                return verified

            async def dummy_verify(self, password: str) -> None:
                await real.dummy_verify(password)

        verifier = CredentialVerifier(DirectUnitOfWork(), accounts, ChangingHasher())
        assert await verifier.verify(account_email(user), password_value()) is None

    asyncio.run(scenario())
