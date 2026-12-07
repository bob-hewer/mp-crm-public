"""Real PostgreSQL acceptance for identity; each test owns a disposable schema."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from contextlib import ExitStack, asynccontextmanager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

import pytest
from sqlalchemy import func, inspect, select
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.schema import CreateSchema, DropSchema

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork, NestedOperationFailedError
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.errors import (
    IdentityAccessDeniedError,
    IdentityConflictError,
    IdentitySchemaError,
    IdentityValidationError,
)
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.models import BootstrapResult
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.core.identity.user_state import account_email, is_administrator
from mp_crm.orm.database import Database
from mp_crm.orm.deployment import DeploymentSchema
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.orm.identity.tables import identity_tables
from mp_crm.records.errors import DefinitionError, RecordError
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.records.writer import RecordWriter
from tests.identity_database import owned_database

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Awaitable, Callable, Generator
    from uuid import UUID

    from dishka import AsyncContainer

pytestmark = pytest.mark.integration


def password_value() -> str:
    return "correct horse battery staple"


@dataclass
class IdentityHarness:
    settings: Settings
    container: AsyncContainer
    database: Database

    async def install_runtime(self) -> None:
        """Install the current release contract before starting runtime consumers."""
        await DeploymentSchema(
            self.database.engine,
            await self.container.get(IdentitySchema),
            await self.container.get(Registry),
        ).migrate(version("mp-crm-server"))

    async def bootstrap(self) -> RecordResult:
        service = await self.container.get(BootstrapAdministrator)
        result = await service.execute(
            email="admin@example.com", display_name="Owner", password=password_value()
        )
        return result.user

    async def counts(self) -> tuple[int, int]:
        # A separate connection sees only committed state, not an ambient UoW.
        async with self.database.engine.connect() as connection:
            registry = await self.container.get(Registry)
            definition = await registry.get(connection, "User")
            users_table = record_table(definition)
            _, credentials_table = identity_tables(users_table)
            users = await connection.scalar(
                select(func.count()).select_from(users_table)
            )
            credentials = await connection.scalar(
                select(func.count()).select_from(credentials_table)
            )
            assert users is not None
            assert credentials is not None
            return int(users), int(credentials)


@asynccontextmanager
async def identity_harness(
    raw_url: str, namespace: str
) -> AsyncGenerator[IdentityHarness]:
    scoped_url = make_url(raw_url).update_query_dict(
        {"options": f"-csearch_path={namespace}"}
    )
    with TemporaryDirectory(prefix="mp-crm-test-files-") as temporary:
        configuration = Path(temporary) / "configuration"
        configuration.mkdir()
        settings = Settings.model_validate(
            {
                "env": "test",
                "file_storage_root": Path(temporary),
                "configuration_source_root": configuration,
                "database_url": scoped_url.render_as_string(hide_password=False),
            }
        )
        container = create_container(settings)
        try:
            yield IdentityHarness(settings, container, await container.get(Database))
        finally:
            await container.close()


Baseline = Literal["identity", "http"]


async def prepare_baseline(harness: IdentityHarness, baseline: Baseline) -> None:
    assert await (await harness.container.get(IdentitySchema)).apply() is True
    if baseline == "http":
        await harness.bootstrap()
        await harness.install_runtime()


class DatabaseTemplates:
    def __init__(self, raw_url: str, resources: ExitStack) -> None:
        self.raw_url = raw_url
        self.namespace = "identity_test_" + uuid4().hex
        self.resources = resources
        self.templates: dict[Baseline, str] = {}

    def template(self, baseline: Baseline) -> str:
        if baseline not in self.templates:
            url = self.resources.enter_context(owned_database(self.raw_url))

            async def install() -> None:
                async with identity_harness(url, self.namespace) as harness:
                    async with harness.database.engine.begin() as connection:
                        await connection.execute(CreateSchema(self.namespace))
                    await prepare_baseline(harness, baseline)

            asyncio.run(install())
            name = make_url(url).database
            assert name is not None
            self.templates[baseline] = name
        return self.templates[baseline]


_DATABASES: ContextVar[DatabaseTemplates | None] = ContextVar("databases", default=None)


@contextmanager
def identity_templates(raw_url: str) -> Generator[None]:
    with ExitStack() as resources:
        token = _DATABASES.set(DatabaseTemplates(raw_url, resources))
        try:
            yield
        finally:
            _DATABASES.reset(token)


def run_identity_scenario(
    scenario: Callable[[IdentityHarness], Awaitable[None]],
    *,
    timeout: float = 30,
    baseline: Baseline = "identity",
    fresh_install: bool = False,
) -> None:
    raw_url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if raw_url is None:
        pytest.skip("MP_CRM_TEST_DATABASE_URL must name the disposable PostgreSQL")
    templates = _DATABASES.get()

    async def execute(url: str, namespace: str, *, initialize: bool) -> None:
        async with identity_harness(url, namespace) as harness:
            if initialize:
                # Restore/transfer tests supply the exact database their CLI uses.
                async with harness.database.engine.begin() as connection:
                    await connection.execute(CreateSchema(namespace))
            try:
                if initialize:
                    await prepare_baseline(harness, baseline)
                async with asyncio.timeout(timeout):
                    await scenario(harness)
            finally:
                if initialize:
                    async with harness.database.engine.begin() as connection:
                        await connection.execute(DropSchema(namespace, cascade=True))

    if fresh_install or templates is None or templates.raw_url != raw_url:
        asyncio.run(execute(raw_url, "identity_test_" + uuid4().hex, initialize=True))
    else:
        with owned_database(raw_url, template=templates.template(baseline)) as url:
            asyncio.run(execute(url, templates.namespace, initialize=False))


async def set_legacy_email(harness: IdentityHarness, user_id: UUID, email: str) -> None:
    # Simulate the persisted key written by a previously installed release.
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        users = record_table(await registry.get(connection, "User"))
        await connection.execute(
            users.update().where(users.c.record_id == user_id).values(email=email)
        )


def test_bootstrap_rejects_new_reserved_address_but_keeps_legacy_administrator() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        bootstrap = await harness.container.get(BootstrapAdministrator)
        legacy = "admin@example.test"
        with pytest.raises(IdentityValidationError):
            await bootstrap.execute(
                email=legacy,
                display_name="Owner",
                password=password_value(),
                only_if_absent=True,
            )
        assert await harness.counts() == (0, 0)
        admin = await harness.bootstrap()
        await set_legacy_email(harness, admin.id, legacy)

        explicit = await bootstrap.execute(
            email=f" {legacy.upper()} ",
            display_name="Ignored",
            password=password_value() + "replacement",
        )
        reinstall = await bootstrap.execute(
            email="", display_name="", password="", only_if_absent=True
        )
        assert not explicit.created
        assert not reinstall.created
        assert explicit.user == reinstall.user
        assert account_email(explicit.user) == legacy
        assert await harness.counts() == (1, 1)
        verifier = await harness.container.get(CredentialVerifier)
        assert (
            await verifier.verify(f" {legacy.upper()} ", password_value())
            == explicit.user
        )
        assert await verifier.verify(legacy, password_value() + "replacement") is None

    run_identity_scenario(scenario)


def test_install_cli_reports_only_new_email_as_correctable() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        environment = os.environ | {
            "MP_CRM_ENV": "test",
            "MP_CRM_DATABASE_URL": harness.settings.database_url.get_secret_value(),
            "MP_CRM_FILE_STORAGE_ROOT": str(harness.settings.file_storage_root),
            "BOOTSTRAP_ADMIN_USERNAME": "",
        }
        command = [
            sys.executable,
            "-c",
            "from mp_crm.bootstrap.install_cli import main; main()",
        ]

        def invoke(email: str, password: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(  # noqa: S603 -- fixed local module, disposable DB.
                command,
                env=environment
                | {
                    "BOOTSTRAP_ADMIN_EMAIL": email,
                    "BOOTSTRAP_ADMIN_PASSWORD": password,
                },
                capture_output=True,
                text=True,
                check=False,
                timeout=20,
            )

        invalid_email_exit = 65
        invalid = "rejected@example.test"
        rejected = await asyncio.to_thread(invoke, invalid, password_value())
        assert rejected.returncode == invalid_email_exit, rejected.stderr
        assert "Invalid initial administrator email" in rejected.stderr
        assert invalid not in rejected.stderr + rejected.stdout
        assert password_value() not in rejected.stderr + rejected.stdout
        other_failure = await asyncio.to_thread(
            invoke, "admin@stand.example.org", "short"
        )
        assert other_failure.returncode == 1, other_failure.stderr
        corrected = await asyncio.to_thread(
            invoke, "admin@stand.example.org", password_value()
        )
        assert corrected.returncode == 0, corrected.stderr
        assert json.loads(corrected.stdout)["administratorCreated"] is True
        repeated = await asyncio.to_thread(invoke, invalid, "short")
        assert repeated.returncode == 0, repeated.stderr
        assert json.loads(repeated.stdout)["administratorCreated"] is False
        verifier = await harness.container.get(CredentialVerifier)
        admin = await verifier.verify("admin@stand.example.org", password_value())
        assert admin is not None
        assert is_administrator(admin)

    run_identity_scenario(scenario)


def test_identity_schema_and_bootstrap_are_idempotent() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        assert await (await harness.container.get(IdentitySchema)).apply() is False
        bootstrap = await harness.container.get(BootstrapAdministrator)
        original = (
            await bootstrap.execute(
                email="admin@example.com",
                username="First.Owner",
                display_name="Owner",
                password=password_value(),
            )
        ).user
        assert original.values["username"] == "first.owner"
        assert original.values["displayName"] == "Owner"
        repeated = await bootstrap.execute(
            email=" ADMIN@example.com ",
            username="replacement",
            display_name="Do not rename",
            password=password_value() + "new",
        )
        assert repeated.created is False
        assert repeated.user == original
        assert await harness.counts() == (1, 1)
        verifier = await harness.container.get(CredentialVerifier)
        assert await verifier.verify("FIRST.OWNER", password_value()) == original
        assert await verifier.verify("replacement", password_value()) is None
        assert (
            await verifier.verify(account_email(original), password_value()) == original
        )
        assert (
            await verifier.verify(account_email(original), password_value() + "new")
        ) is None
        with pytest.raises(IdentityConflictError):
            await bootstrap.execute(
                email="other@example.com",
                display_name="Other",
                password=password_value(),
            )
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_identity_accounts_survive_new_container() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(UserAdministration)
        user = await writer.create(
            admin.id,
            email=" USER@example.com ",
            display_name=" Musician ",
            password=password_value(),
        )
        assert account_email(user) == "user@example.com"
        assert user.values["displayName"] == "Musician"
        assert not is_administrator(user)
        other = create_container(harness.settings)
        try:
            reader = await other.get(UserReader)
            verifier = await other.get(CredentialVerifier)
            assert await reader.get(admin.id, user.id) == user
            assert await verifier.verify(account_email(user), password_value()) == user
            assert password_value() not in repr(user)
            assert await harness.counts() == (2, 2)
        finally:
            await other.close()

    run_identity_scenario(scenario)


def test_identity_concurrent_duplicate_account_is_atomic() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(UserAdministration)
        results = await asyncio.gather(
            writer.create(
                admin.id,
                email="same@example.com",
                display_name="First",
                password=password_value(),
            ),
            writer.create(
                admin.id,
                email="SAME@example.com",
                display_name="Second",
                password=password_value(),
            ),
            return_exceptions=True,
        )
        assert sum(isinstance(value, RecordResult) for value in results) == 1
        assert sum(isinstance(value, IdentityConflictError) for value in results) == 1
        assert await harness.counts() == (2, 2)

    run_identity_scenario(scenario)


def test_identity_concurrent_bootstrap_creates_one_admin() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        bootstrap = await harness.container.get(BootstrapAdministrator)
        results = await asyncio.gather(
            bootstrap.execute(
                email="first@example.com",
                display_name="First",
                password=password_value(),
            ),
            bootstrap.execute(
                email="second@example.com",
                display_name="Second",
                password=password_value(),
            ),
            return_exceptions=True,
        )
        assert sum(isinstance(value, BootstrapResult) for value in results) == 1
        assert sum(isinstance(value, IdentityConflictError) for value in results) == 1
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_identity_permissions_versions_blocking_and_reset() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(UserAdministration)
        reader = await harness.container.get(UserReader)
        verifier = await harness.container.get(CredentialVerifier)
        user = await writer.create(
            admin.id,
            email="user@example.com",
            display_name="User",
            password=password_value(),
        )
        with pytest.raises(IdentityAccessDeniedError):
            await reader.list(user.id)
        with pytest.raises(IdentityAccessDeniedError):
            await writer.create(
                user.id,
                email="forbidden@example.com",
                display_name="No",
                password=password_value(),
            )
        with pytest.raises(IdentityConflictError):
            await writer.set_blocked(admin.id, admin.id, admin.version, blocked=True)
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
        restored = await writer.set_blocked(
            admin.id,
            user.id,
            blocked.version,
            blocked=False,
        )
        changed = await writer.reset_password(
            admin.id,
            user.id,
            restored.version,
            password=password_value() + "new",
        )
        assert changed.version == restored.version + 1
        assert await verifier.verify(account_email(user), password_value()) is None
        assert (
            await verifier.verify(account_email(user), password_value() + "new")
        ) == changed
        with pytest.raises(IdentityConflictError):
            await writer.reset_password(
                admin.id,
                user.id,
                restored.version,
                password=password_value(),
            )
        assert (
            await verifier.verify(account_email(user), password_value() + "new")
        ) == changed
        assert await harness.counts() == (2, 2)

    run_identity_scenario(scenario)


def test_identity_outer_transaction_rolls_back_user_and_credential() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(UserAdministration)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            await writer.create(
                admin.id,
                email="rollback@example.com",
                display_name="Rollback",
                password=password_value(),
            )
            message = "Deliberate outer failure"
            raise RuntimeError(message)

        with pytest.raises(RuntimeError, match="Deliberate outer failure"):
            await uow.execute(operation)
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_identity_caught_nested_conflict_still_rolls_back() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(UserAdministration)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            await writer.create(
                admin.id,
                email="rollback@example.com",
                display_name="Rollback",
                password=password_value(),
            )
            with pytest.raises(IdentityConflictError):
                await writer.create(
                    admin.id,
                    email="ADMIN@example.com",
                    display_name="Duplicate",
                    password=password_value(),
                )

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(operation)
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_identity_cli_bootstrap_reads_password_only_from_stdin() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        environment = os.environ | {
            "MP_CRM_DATABASE_URL": harness.settings.database_url.get_secret_value(),
        }
        command = [
            sys.executable,
            "-m",
            "mp_crm.bootstrap.identity_cli",
            "bootstrap-admin",
            "--email",
            "cli@example.com",
            "--username",
            "owner.cli",
            "--display-name",
            "CLI Owner",
            "--password-stdin",
        ]

        def invoke() -> subprocess.CompletedProcess[str]:
            return subprocess.run(  # noqa: S603 -- fixed local module, disposable DB.
                command,
                input=password_value() + "\n",
                env=environment,
                capture_output=True,
                text=True,
                check=False,
                timeout=20,
            )

        result = await asyncio.to_thread(invoke)
        assert result.returncode == 0, result.stderr
        payload = json.loads(result.stdout)
        assert payload["created"] is True
        assert payload["user"]["values"]["email"] == "cli@example.com"
        assert payload["user"]["values"]["username"] == "owner.cli"
        assert "password" not in payload["user"]["values"]
        assert "passwordHash" not in payload["user"]["values"]
        assert password_value() not in result.stdout + result.stderr
        assert "$argon2" not in result.stdout + result.stderr
        # The CLI also installs the credential-free System automation identity.
        assert await harness.counts() == (2, 1)

    run_identity_scenario(scenario)


def test_identity_nested_validation_failure_is_rollback_only() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(UserAdministration)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            await writer.create(
                admin.id,
                email="rollback@example.com",
                display_name="Rollback",
                password=password_value(),
            )
            with pytest.raises(IdentityValidationError):
                await writer.create(
                    admin.id,
                    email="invalid",
                    display_name="Invalid",
                    password=password_value(),
                )

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(operation)
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_identity_schema_rejects_partial_installation_without_data_loss() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            definition = await registry.get(connection, "User")
            schema_table, _ = identity_tables(record_table(definition))
            await connection.run_sync(schema_table.drop)
        installer = await harness.container.get(IdentitySchema)
        with pytest.raises(IdentitySchemaError, match="Partial credential schema"):
            await installer.apply()
        assert await harness.counts() == (1, 1)
        reader = await harness.container.get(UserReader)
        assert await reader.get(admin.id, admin.id) == admin

    run_identity_scenario(scenario)


def test_user_is_one_generic_record_identity() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        reader = await harness.container.get(RecordReader)
        assert await reader.get("User", user.id) == user
        assert await reader.count("User") == 1
        assert "password_hash" not in user.values
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "User")
            identities = await connection.execute(
                select(identity_table.c.id).where(
                    identity_table.c.object_id == definition.id,
                ),
            )
            assert list(identities.scalars()) == [user.id]
            names = await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )
            assert "iam_user" not in names

    run_identity_scenario(scenario)


def test_user_extension_survives_apply_restart_and_identity_commands(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            before = await registry.get(connection, "User")
        catalogue = await harness.container.get(SystemCatalogue)
        source = json.loads(
            next(
                item for item in catalogue.definitions() if item.key == "User"
            ).snapshot
        )
        source["fields"]["department"] = {"type": "short_text"}
        directory = tmp_path / "system-extension"
        directory.mkdir()
        (directory / "User.json").write_text(json.dumps(source), encoding="utf-8")
        schemas = await harness.container.get(SchemaApplier)
        await schemas.apply(directory)
        await schemas.apply(directory)
        async with harness.database.engine.connect() as connection:
            after = await registry.get(connection, "User")
        assert before.id == after.id
        assert {f.key: f.id for f in before.fields} == {
            f.key: after.field(f.key).id for f in before.fields
        }
        reader = await harness.container.get(RecordReader)
        initial = await reader.get("User", admin.id)
        assert initial.values["department"] is None
        assert initial.id == admin.id
        writer = await harness.container.get(RecordWriter)
        updated = await writer.update(
            "User",
            admin.id,
            initial.version,
            {"department": "Studio"},
        )
        assert updated.version == initial.version + 1
        other = create_container(harness.settings)
        try:
            installer = await other.get(IdentitySchema)
            assert await installer.apply() is False
            public_reader = await other.get(UserReader)
            reloaded = await public_reader.get(admin.id, admin.id)
            assert reloaded.values["department"] == "Studio"
            verifier = await other.get(CredentialVerifier)
            assert (
                await verifier.verify(account_email(admin), password_value())
                == reloaded
            )
        finally:
            await other.close()

    run_identity_scenario(scenario)


def test_generic_user_mutations_cannot_bypass_account_commands() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        writer = await harness.container.get(RecordWriter)
        with pytest.raises(RecordError):
            await writer.create(
                "User",
                {"email": "bypass@example.com", "displayName": "Bypass"},
            )
        for field in (
            "email",
            "isSystemAdministrator",
            "blockedAt",
            "credentialVersion",
        ):
            with pytest.raises(RecordError):
                await writer.update("User", admin.id, admin.version, {field: None})
        with pytest.raises(RecordError):
            await writer.archive("User", admin.id, admin.version)
        reader = await harness.container.get(RecordReader)
        assert await reader.get("User", admin.id) == admin
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_system_definition_tampering_is_rejected_without_data_loss(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        catalogue = await harness.container.get(SystemCatalogue)
        source = json.loads(
            next(
                item for item in catalogue.definitions() if item.key == "User"
            ).snapshot
        )
        source["fields"]["isSystemAdministrator"]["editability"] = "editable"
        directory = tmp_path / "tampered"
        directory.mkdir()
        (directory / "User.json").write_text(json.dumps(source), encoding="utf-8")
        with pytest.raises(DefinitionError):
            await (await harness.container.get(SchemaApplier)).apply(directory)
        reader = await harness.container.get(RecordReader)
        assert await reader.get("User", admin.id) == admin
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)


def test_credentials_fk_rejects_a_record_of_another_type(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        directory = tmp_path / "other-entity"
        directory.mkdir()
        document = {
            "formatVersion": 2,
            "key": "Other",
            "titleField": "name",
            "persistence": "physical",
            "fields": {"name": {"type": "short_text"}},
        }
        (directory / "Other.json").write_text(json.dumps(document), encoding="utf-8")
        await (await harness.container.get(SchemaApplier)).apply(directory)
        writer = await harness.container.get(RecordWriter)
        unrelated = await writer.create("Other", {"name": "Not an account"})
        credentials = await harness.container.get(ICredentialRepository)
        uow = await harness.container.get(IUnitOfWork)
        with pytest.raises(IntegrityError):
            await uow.execute(
                lambda: credentials.insert(unrelated.id, "invalid-test-hash")
            )
        assert await harness.counts() == (0, 0)

    run_identity_scenario(scenario)


def test_legacy_identity_tables_are_not_dropped_or_adopted() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await connection.exec_driver_sql("CREATE TABLE iam_user (sentinel integer)")
            await connection.exec_driver_sql("INSERT INTO iam_user VALUES (17)")
        with pytest.raises(IdentitySchemaError, match="Legacy iam_user"):
            await (await harness.container.get(IdentitySchema)).apply()
        async with harness.database.engine.connect() as connection:
            result = await connection.exec_driver_sql("SELECT sentinel FROM iam_user")
            expected_sentinel = 17
            assert result.scalar_one() == expected_sentinel
        reader = await harness.container.get(UserReader)
        assert await reader.get(admin.id, admin.id) == admin
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario)
