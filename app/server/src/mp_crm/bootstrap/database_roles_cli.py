"""Deploy-only role provisioning; never imported by HTTP/worker composition."""

import argparse
import asyncio
from pathlib import Path

from pydantic import SecretStr, ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.config import load_settings
from mp_crm.orm.backup_roles import configure_restore_login, restore_secret
from mp_crm.orm.database import Database
from mp_crm.orm.database_roles import (
    ApplicationRoles,
    DatabaseRoleError,
    apply_grants,
    prepare_roles,
)


class RoleSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="MP_CRM_", extra="ignore", hide_input_in_errors=True
    )
    runtime_database_user: str = "mp_crm_runtime"
    runtime_database_password: SecretStr = SecretStr("")
    restore_key_file: Path | None = None
    publisher_database_user: str = "mp_crm_publisher"
    publisher_database_password: SecretStr = SecretStr("")


async def administer(*, prepare: bool) -> None:
    settings = RoleSettings()
    roles = ApplicationRoles(
        settings.runtime_database_user, settings.publisher_database_user
    )
    process_settings = load_settings()
    owner_password = make_url(process_settings.database_url.get_secret_value()).password
    if owner_password and owner_password in {
        settings.runtime_database_password.get_secret_value(),
        settings.publisher_database_password.get_secret_value(),
    }:
        message = (
            "Deployment owner password must differ from application role passwords"
        )
        raise DatabaseRoleError(message)
    database = Database(process_settings)
    try:
        async with database.engine.begin() as connection:
            if prepare:
                await connection.run_sync(
                    prepare_roles,
                    roles,
                    settings.runtime_database_password.get_secret_value(),
                    settings.publisher_database_password.get_secret_value(),
                )
            else:
                await connection.run_sync(
                    apply_grants, roles, system_catalogue().definitions()
                )
            if settings.restore_key_file is not None:
                await connection.run_sync(
                    configure_restore_login,
                    roles,
                    restore_secret(settings.restore_key_file, create=True),
                    grants=not prepare,
                )
    finally:
        await database.close()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Provision dedicated MP CRM database roles"
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", action="store_true")
    mode.add_argument("--apply", action="store_true")
    arguments = parser.parse_args()
    try:
        asyncio.run(administer(prepare=arguments.prepare))
    except (DatabaseRoleError, SQLAlchemyError, ValidationError):
        message = (
            "Database role administration failed; verify deployment owner and roles"
        )
        raise SystemExit(message) from None


if __name__ == "__main__":
    main()
