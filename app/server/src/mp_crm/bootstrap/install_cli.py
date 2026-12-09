"""Install the selected release and reconcile its deployment state."""

import argparse
import asyncio
import json
import sys
from dataclasses import asdict
from importlib.metadata import version
from pathlib import Path

from pydantic import SecretStr, ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.deployment_lifecycle import managed_deployment, run_transition
from mp_crm.core.access.errors import AccessError
from mp_crm.core.config import Environment, load_settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.errors import ConfigurationError
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.execution.context import ensure_context
from mp_crm.core.execution.errors import ExecutionError
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.errors import (
    IdentityError,
    IdentitySchemaError,
    InvalidAccountEmailError,
)
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.product_version import product_version
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.orm.database import Database
from mp_crm.orm.deployment import DeploymentSchema
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.errors import DefinitionError, RecordError
from mp_crm.records.registry import Registry

# The host installer can prompt again for this input without repeating setup.
INVALID_ADMIN_EMAIL_EXIT = 65


class AdministratorSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="BOOTSTRAP_ADMIN_", extra="ignore", hide_input_in_errors=True
    )
    email: str = ""
    username: str = ""
    display_name: str = "Administrator"
    password: SecretStr = SecretStr("")


async def install(
    *,
    plan: bool = False,
    rollback: bool = False,
    rollback_plan: bool = False,
    refresh_local_factory: bool = False,
    transition: bool = False,
) -> dict[str, object]:
    settings = load_settings()
    if managed_deployment() and not transition:
        message = "Use mp-crm-install --transition for the managed deployment"
        raise IdentitySchemaError(message)
    if refresh_local_factory and (
        settings.env is not Environment.DEVELOPMENT or rollback or rollback_plan
    ):
        message = (
            "Factory refresh is available only during forward development installation"
        )
        raise IdentitySchemaError(message)
    container = create_container(settings)
    try:
        release = product_version(version("mp-crm-server"))
        if transition:
            return await run_transition(
                container,
                release,
                local_refresh=refresh_local_factory,
                deploy_root=Path("/data/deploy"),
            )
        database = await container.get(Database)
        schemas = DeploymentSchema(
            database.engine,
            await container.get(IdentitySchema),
            await container.get(Registry),
        )
        if rollback or rollback_plan:
            return asdict(await schemas.rollback(release, plan=rollback_plan))
        if plan:
            return asdict(
                await schemas.plan(release, refresh_local_factory=refresh_local_factory)
            )
        sources = (
            await container.get(ISourceArchive)
            if settings.configuration_source_root is not None
            else None
        )
        migrated = await schemas.migrate(
            release,
            refresh_local_factory=refresh_local_factory,
            metadata_sources=sources,
        )
        administrator = AdministratorSettings()
        with ensure_context():
            await (await container.get(VirtualIdentities)).ensure_system()
            result = await (await container.get(BootstrapAdministrator)).execute(
                email=administrator.email,
                display_name=administrator.display_name,
                username=administrator.username or None,
                password=administrator.password.get_secret_value(),
                only_if_absent=True,
            )
        await (await container.get(WorkflowHumanTasks)).backfill()
        metadata = None
        if settings.configuration_source_root is not None:
            publication = await container.get(ConfigurationAdministration)
            metadata = await publication.load_on_start(upgrade=True)
        return {
            "metadata": metadata,
            "version": release,
            "migrated": migrated,
            "administratorCreated": result.created,
        }
    finally:
        await container.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument(
        "--transition", action="store_true", help="Run the managed Compose transition"
    )
    modes.add_argument(
        "--plan", action="store_true", help="Inspect actual migrations and roll back"
    )
    modes.add_argument(
        "--rollback-plan",
        action="store_true",
        help="Verify a data-preserving rollback to this installed image",
    )
    modes.add_argument(
        "--rollback",
        action="store_true",
        help="Activate this installed factory view, retaining newer data",
    )
    parser.add_argument(
        "--refresh-local-factory",
        action="store_true",
        help="Refresh local development factory metadata under the active version",
    )
    arguments = parser.parse_args()
    try:
        loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        with asyncio.Runner(loop_factory=loop_factory) as runner:
            result = runner.run(
                install(
                    plan=arguments.plan,
                    rollback=arguments.rollback,
                    rollback_plan=arguments.rollback_plan,
                    refresh_local_factory=arguments.refresh_local_factory,
                    transition=arguments.transition,
                )
            )
    except InvalidAccountEmailError as error:
        sys.stderr.write(f"Invalid initial administrator email: {error}\n")
        raise SystemExit(INVALID_ADMIN_EMAIL_EXIT) from None
    except (IdentitySchemaError, DefinitionError, ConfigurationError) as error:
        # These owner errors name schema keys/contracts, never environment secrets
        # or database driver parameters. Operators need the conflicting resource.
        raise SystemExit(str(error)) from None
    except (
        IdentityError,
        RecordError,
        SQLAlchemyError,
        ValidationError,
        AccessError,
        ExecutionError,
    ):
        message = (
            "Installation failed; check deployment settings and schema compatibility"
        )
        raise SystemExit(message) from None
    sys.stdout.write(json.dumps(result) + "\n")
