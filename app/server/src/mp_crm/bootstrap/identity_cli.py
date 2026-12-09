"""Trusted local account CLI; never a public login or an HTTP authorization bypass."""

import argparse
import asyncio
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from uuid import UUID

from argon2.exceptions import HashingError
from dishka import AsyncContainer
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.deployment_lifecycle import managed_deployment
from mp_crm.bootstrap.identity_password_input import read_password
from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.access.system_roles import SystemRoles
from mp_crm.core.config import load_settings
from mp_crm.core.execution.context import actor_context, ensure_context
from mp_crm.core.execution.errors import ExecutionError
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.errors import IdentityError, IdentityValidationError
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.access.schema import AccessSchema
from mp_crm.orm.access.tables import ACCESS_SCHEMA_REVISION
from mp_crm.orm.auth.schema import AuthenticationSchema
from mp_crm.orm.auth.tables import AUTH_REVISION
from mp_crm.orm.database import Database
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.orm.identity.tables import IDENTITY_REVISION
from mp_crm.records.errors import RecordError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.serialization import record_payload


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Trusted MP CRM account administration"
    )
    parser.add_argument("--env-file", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("schema-apply")
    commands.add_parser("access-schema-apply")
    commands.add_parser("system-fields-apply")
    commands.add_parser("auth-schema-apply")
    commands.add_parser("system-roles-apply")
    for name in ("bootstrap-admin", "create-user"):
        command = commands.add_parser(name)
        command.add_argument("--email", required=True)
        command.add_argument("--display-name", required=True)
        command.add_argument("--password-stdin", action="store_true")
        if name == "bootstrap-admin":
            command.add_argument("--username")
        if name == "create-user":
            command.add_argument("--actor", type=UUID, required=True)
    listed = commands.add_parser("list-users")
    listed.add_argument("--actor", type=UUID, required=True)
    listed.add_argument("--limit", type=int, default=50)
    listed.add_argument("--offset", type=int, default=0)
    for name in ("get-user", "block-user", "unblock-user", "reset-password"):
        command = commands.add_parser(name)
        command.add_argument("--actor", type=UUID, required=True)
        command.add_argument("--user-id", type=UUID, required=True)
        if name != "get-user":
            command.add_argument("--expected-version", type=int, required=True)
        if name == "reset-password":
            command.add_argument("--password-stdin", action="store_true")
    return parser


async def run_schema_command(command: str, container: AsyncContainer) -> object:
    if command == "system-roles-apply":
        return record_payload(await (await container.get(SystemRoles)).ensure())
    if command in {
        "schema-apply",
        "access-schema-apply",
        "system-fields-apply",
        "auth-schema-apply",
    }:
        if command == "schema-apply":
            schema = await container.get(IdentitySchema)
            schema_result = {
                "created": await schema.apply(),
                "revision": IDENTITY_REVISION,
            }
            await (await container.get(SystemRoles)).ensure()
        elif command == "system-fields-apply":
            schema_result = {
                "changed": await (
                    await container.get(SchemaApplier)
                ).upgrade_system_fields()
            }
            await (await container.get(IdentitySchema)).upgrade_api_credentials()
        elif command == "auth-schema-apply":
            database = await container.get(Database)
            registry = await container.get(Registry)
            schema_result = {
                "changed": await AuthenticationSchema.upgrade(
                    database.engine, registry
                ),
                "revision": AUTH_REVISION,
            }
            await (await container.get(SchemaApplier)).upgrade_system_fields()
            await (await container.get(IdentitySchema)).upgrade_api_credentials()
        else:
            database = await container.get(Database)
            registry = await container.get(Registry)
            changed = await AccessSchema.upgrade(database.engine, registry)
            schema_result = {"changed": changed, "revision": ACCESS_SCHEMA_REVISION}
        if command in {"schema-apply", "system-fields-apply", "auth-schema-apply"}:
            await (await container.get(VirtualIdentities)).ensure_system()
        return schema_result
    message = "Unsupported schema command"
    raise IdentityValidationError(message)


async def run(
    arguments: argparse.Namespace,
    container: AsyncContainer,
    *,
    password: str | None = None,
) -> object:
    """All commands use the same application services; no direct account SQL."""
    if arguments.command in {
        "schema-apply",
        "access-schema-apply",
        "system-fields-apply",
        "auth-schema-apply",
        "system-roles-apply",
    }:
        return await run_schema_command(arguments.command, container)
    if arguments.command in {"bootstrap-admin", "create-user", "reset-password"}:
        if password is None:
            message = "Password input is required"
            raise IdentityValidationError(message)
        if arguments.command == "bootstrap-admin":
            await (await container.get(IdentitySchema)).apply()
            await (await container.get(SystemRoles)).ensure()
            await (await container.get(VirtualIdentities)).ensure_system()
            bootstrap = await container.get(BootstrapAdministrator)
            result = await bootstrap.execute(
                username=arguments.username,
                email=arguments.email,
                display_name=arguments.display_name,
                password=password,
            )
            return {"created": result.created, "user": record_payload(result.user)}
        writer = await container.get(UserAdministration)
        if arguments.command == "create-user":
            user = await writer.create(
                arguments.actor,
                email=arguments.email,
                display_name=arguments.display_name,
                password=password,
            )
        else:
            user = await writer.reset_password(
                arguments.actor,
                arguments.user_id,
                arguments.expected_version,
                password=password,
            )
        return record_payload(user)
    if arguments.command in {"block-user", "unblock-user"}:
        writer = await container.get(UserAdministration)
        return record_payload(
            await writer.set_blocked(
                arguments.actor,
                arguments.user_id,
                arguments.expected_version,
                blocked=arguments.command == "block-user",
            )
        )
    reader = await container.get(UserReader)
    if arguments.command == "get-user":
        return record_payload(await reader.get(arguments.actor, arguments.user_id))
    return [
        record_payload(user)
        for user in await reader.list(
            arguments.actor,
            limit=arguments.limit,
            offset=arguments.offset,
        )
    ]


def main(argv: Sequence[str] | None = None) -> None:
    parser = build_parser()
    arguments = parser.parse_args(argv)
    try:
        settings = load_settings(arguments.env_file)
        password = None
        if arguments.command == "bootstrap-admin" and managed_deployment():
            message = "Open CRM in the browser to register the first administrator"
            raise IdentityValidationError(message)
        if arguments.command in {"bootstrap-admin", "create-user", "reset-password"}:
            password = read_password(from_stdin=arguments.password_stdin)

        async def execute() -> object:
            container = create_container(settings)
            try:
                actor = getattr(arguments, "actor", None)
                if isinstance(actor, UUID):
                    with actor_context(actor, origin="maintenance"):
                        return await run(arguments, container, password=password)
                with ensure_context():
                    return await run(arguments, container, password=password)
            finally:
                await container.close()

        loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        with asyncio.Runner(loop_factory=loop_factory) as runner:
            result = runner.run(execute())
    except (
        ExecutionError,
        AccessSchemaError,
        IdentityError,
        RecordError,
        ValidationError,
        FileNotFoundError,
    ) as error:
        parser.exit(2, f"error: {error}\n")
    except SQLAlchemyError, HashingError:
        parser.exit(1, "error: account storage or password service unavailable\n")
    else:
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
