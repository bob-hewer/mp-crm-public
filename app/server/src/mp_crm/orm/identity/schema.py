"""One installation transaction: generic system entities plus private credentials."""

from sqlalchemy import Connection, func, inspect, select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.user_state import USER_ENTITY_KEY
from mp_crm.orm.access.schema import AccessSchema
from mp_crm.orm.auth.schema import AuthenticationSchema
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.configuration.schema import ConfigurationSchema
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.factory_schema import FactorySchemaResult
from mp_crm.orm.field_editing import install_field_editing
from mp_crm.orm.identity.api_credentials import install_api_credentials
from mp_crm.orm.identity.tables import IDENTITY_REVISION, SCHEMA_LOCK, identity_tables
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table


def _existing_tables(connection: Connection) -> set[str]:
    return set(inspect(connection).get_table_names())


class IdentitySchema:
    def __init__(
        self,
        engine: AsyncEngine,
        schemas: SchemaApplier,
        registry: Registry,
    ) -> None:
        self._engine = engine
        self._schemas = schemas
        self._registry = registry

    async def apply(self) -> bool:
        async with self._engine.begin() as connection:
            return await self.install(connection)

    async def install(self, connection: AsyncConnection) -> bool:
        """Install on the caller's transaction; used only for an empty database."""
        await lock_calculations(connection)
        await connection.execute(select(func.pg_advisory_xact_lock(SCHEMA_LOCK)))
        existing = await connection.run_sync(_existing_tables)
        if "iam_user" in existing:
            message = (
                "Legacy iam_user schema detected; "
                "no migration or deletion was performed"
            )
            raise IdentitySchemaError(message)
        configuration_changed = await ConfigurationSchema.install(connection)
        execution_changed = await ExecutionSchema.install(connection)
        await install_field_editing(connection)
        await self._schemas.install_system(connection)
        user = await self._registry.get(connection, USER_ENTITY_KEY)
        if user.persistence != "system":
            message = "User must be the registered system entity"
            raise IdentitySchemaError(message)
        marker, credentials = identity_tables(record_table(user))
        owned = {marker.name, credentials.name}
        present = owned & existing
        if present and present != owned:
            message = "Partial credential schema; no changes were made"
            raise IdentitySchemaError(message)
        if present:
            revisions = await connection.execute(select(marker.c.revision))
            if list(revisions.scalars()) != [IDENTITY_REVISION]:
                message = "Incompatible credential schema revision"
                raise IdentitySchemaError(message)
            await connection.run_sync(
                _verify_credentials,
                credentials.name,
                record_table(user).name,
            )
            auth_changed = await AuthenticationSchema.install(
                connection, record_table(user)
            )
            access_changed = await AccessSchema.install(connection, self._registry)
            api_changed = await install_api_credentials(connection, record_table(user))
            return (
                auth_changed
                or access_changed
                or execution_changed
                or configuration_changed
                or api_changed
            )
        await connection.run_sync(
            lambda sync: marker.metadata.create_all(sync, checkfirst=False),
        )
        await connection.execute(marker.insert().values(revision=IDENTITY_REVISION))
        await AuthenticationSchema.install(connection, record_table(user))
        await AccessSchema.install(connection, self._registry)
        await install_api_credentials(connection, record_table(user))
        return True

    async def verify(self, connection: AsyncConnection) -> None:
        """Validate private identity storage without republishing metadata/layouts."""
        user = await self._registry.get(connection, USER_ENTITY_KEY)
        marker, credentials = identity_tables(record_table(user))
        existing = await connection.run_sync(_existing_tables)
        if not {marker.name, credentials.name} <= existing:
            message = "Partial credential schema; no changes were made"
            raise IdentitySchemaError(message)
        if list((await connection.execute(select(marker.c.revision))).scalars()) != [
            IDENTITY_REVISION
        ]:
            message = "Incompatible credential schema revision"
            raise IdentitySchemaError(message)
        await connection.run_sync(
            _verify_credentials, credentials.name, record_table(user).name
        )

    async def upgrade_registry_storage(self, connection: AsyncConnection) -> None:
        """Delegate explicit upgrades to the existing schema publication owner."""
        await self._schemas.upgrade_storage(connection)
        user = await self._registry.get(connection, USER_ENTITY_KEY)
        await install_api_credentials(connection, record_table(user))

    def factory_schema_digest(self) -> str:
        """The immutable package's factory definition, independent of extensions."""
        return self._schemas.factory_schema_digest()

    async def reconcile_factory_schema(
        self, connection: AsyncConnection, *, rollback: bool = False
    ) -> FactorySchemaResult:
        """Keep factory publication inside the deployment owner's transaction."""
        return await self._schemas.reconcile_factory_schema(
            connection, rollback=rollback
        )

    async def upgrade_api_credentials(self) -> bool:
        async with self._engine.begin() as connection:
            await lock_calculations(connection)
            await connection.execute(select(func.pg_advisory_xact_lock(SCHEMA_LOCK)))
            user = await self._registry.get(connection, USER_ENTITY_KEY)
            return await install_api_credentials(connection, record_table(user))


def _verify_credentials(
    connection: Connection,
    credential_table: str,
    user_table: str,
) -> None:
    inspector = inspect(connection)
    columns = {item["name"] for item in inspector.get_columns(credential_table)}
    if columns != {"user_id", "password_hash", "changed_at"}:
        message = "Unexpected private credential columns"
        raise IdentitySchemaError(message)
    key = inspector.get_pk_constraint(credential_table)["constrained_columns"]
    references = inspector.get_foreign_keys(credential_table)
    valid_reference = any(
        item["constrained_columns"] == ["user_id"]
        and item["referred_table"] == user_table
        and item["referred_columns"] == ["record_id"]
        for item in references
    )
    if key != ["user_id"] or not valid_reference:
        message = "Credentials are not linked to the generic User record identity"
        raise IdentitySchemaError(message)
