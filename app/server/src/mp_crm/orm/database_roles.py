"""Deploy-only PostgreSQL privilege boundary for application identities."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import Connection, inspect, text

from mp_crm.orm.factory_schema import factory_schema_table, load_factory_baseline_sync
from mp_crm.orm.record_schema_ddl import ensure_trigram_extension
from mp_crm.orm.system_publication import install_system_capabilities

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import ObjectDefinition


class DatabaseRoleError(ValueError):
    """The dedicated application database cannot be secured safely."""


@dataclass(frozen=True, slots=True)
class ApplicationRoles:
    runtime: str
    publisher: str

    def __post_init__(self) -> None:
        if self.runtime == self.publisher or any(
            re.fullmatch(r"[a-z][a-z0-9_]{0,62}", name) is None
            or name.startswith("pg_")
            or name == "public"
            for name in (self.runtime, self.publisher)
        ):
            message = "Use two distinct lowercase PostgreSQL application role names"
            raise DatabaseRoleError(message)


def deployment_role_context(
    connection: Connection, roles: ApplicationRoles
) -> tuple[str, str]:
    owner = connection.scalar(text("SELECT current_user"))
    schema = connection.scalar(text("SELECT current_schema()"))
    if (
        not isinstance(owner, str)
        or not isinstance(schema, str)
        or owner in {roles.runtime, roles.publisher}
    ):
        message = "Role administration requires a separate deployment owner"
        raise DatabaseRoleError(message)
    return owner, schema


def prepare_roles(
    connection: Connection,
    roles: ApplicationRoles,
    runtime_password: str,
    publisher_password: str,
) -> None:
    """Create/update dedicated LOGIN roles without putting secrets in SQL text."""
    deployment_role_context(connection, roles)
    if (
        not runtime_password
        or not publisher_password
        or runtime_password == publisher_password
    ):
        message = "Provide distinct operator-selected application database passwords"
        raise DatabaseRoleError(message)
    for name, password in (
        (roles.runtime, runtime_password),
        (roles.publisher, publisher_password),
    ):
        existing = connection.execute(
            text(
                "SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, "
                "rolbypassrls FROM pg_roles WHERE rolname=:name"
            ),
            {"name": name},
        ).one_or_none()
        member = connection.scalar(
            text(
                "SELECT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r "
                "ON r.oid=m.member WHERE r.rolname=:name)"
            ),
            {"name": name},
        )
        if member or (existing is not None and any(existing)):
            message = "Application role has elevated attributes or inherited membership"
            raise DatabaseRoleError(message)
        connection.execute(
            text(
                "SELECT set_config('mp_crm.role_name', :name, true), "
                "set_config('mp_crm.role_password', :password, true)"
            ),
            {"name": name, "password": password},
        )
        connection.execute(
            text("""
            DO $roles$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles
                    WHERE rolname=current_setting('mp_crm.role_name')) THEN
                    EXECUTE format('CREATE ROLE %I LOGIN NOINHERIT',
                        current_setting('mp_crm.role_name'));
                END IF;
                EXECUTE format('ALTER ROLE %I LOGIN NOINHERIT PASSWORD %L',
                    current_setting('mp_crm.role_name'),
                    current_setting('mp_crm.role_password'));
            END $roles$
        """)
        )
    quote = connection.dialect.identifier_preparer.quote_identifier
    owner, _schema = deployment_role_context(connection, roles)
    connection.exec_driver_sql(f"GRANT {quote(roles.publisher)} TO {quote(owner)}")


_PUBLISHER_OWNED = frozenset(
    {
        "mp_registry_object",
        "mp_registry_field",
        "mp_registry_publication",
        "mp_layout_document",
    }
)
_APPEND_ONLY = frozenset({"mp_audit_entry", "mp_domain_event", "mp_pipeline_history"})
_PUBLISHER_WRITE = frozenset(
    {
        "mp_configuration_resource",
        "mp_configuration_preference_defaults",
        "mp_runtime_cache_revision",
        "mp_durable_job",
        "mp_crm_task_root_backfill",
        "mp_record_number_counter",
        "mp_record_expression_state",
        "mp_record_expression_revision",
        "mp_blob_deletion",
        "mp_kanban_position",
        "mp_kanban_board",
        "mp_field_editing",
        "mp_field_retirement",
        "mp_pipeline_configuration",
    }
)
_PRIVATE_CREDENTIALS = frozenset(
    {
        "auth_credential",
        "auth_login_throttle",
        "mp_push_subscription",
        "auth_invitation",
        "auth_password_reset",
    }
)


def _runtime_access(name: str) -> str:
    if name in {
        "mp_contact_field_upgrade",
        "mp_contact_field_issue",
        "mp_field_retirement",
        "mp_configuration_preference_defaults",
        "mp_workflow",
        "mp_workflow_action",
    }:
        return "SELECT"
    if name in {"mp_phone_defaults", "mp_record_number_counter"}:
        return "SELECT, UPDATE"
    if name == "mp_execution_runtime":
        return "SELECT, INSERT, UPDATE"
    if name in _APPEND_ONLY:
        return "SELECT, INSERT"
    if name.endswith("_schema") or name in {
        "mp_factory_schema",
        "mp_push_vapid_key",
        "mp_deployment_contract",
        "mp_deployment_state",
        "mp_deployment_release",
        "mp_registry_field",
        "mp_registry_publication",
        "mp_layout_document",
        "mp_configuration_resource",
        "mp_registry_object",
        "mp_pipeline_configuration",
    }:
        return "SELECT"
    return "SELECT, INSERT, UPDATE, DELETE"


_PUBLISHER_SPECIAL_ACCESS = {
    "mp_push_vapid_key": "SELECT (singleton)",
    "mp_execution_runtime": "SELECT, INSERT, UPDATE",
    "mp_calculation_pending": "SELECT, INSERT, DELETE",
    "mp_record_generated_draft": "SELECT, UPDATE (allocations), REFERENCES",
}


def _publisher_access(name: str) -> str:
    special = _PUBLISHER_SPECIAL_ACCESS.get(name)
    if special is not None:
        return special
    if name in {"mp_factory_schema", "mp_deployment_contract", "mp_deployment_state"}:
        return "SELECT"
    if name in _APPEND_ONLY:
        return "SELECT, INSERT"
    if name in _PUBLISHER_WRITE:
        return "SELECT, INSERT, UPDATE, DELETE, REFERENCES"
    return "SELECT, REFERENCES"


def _grant_runtime_access(
    connection: Connection, name: str, table: str, runtime: str
) -> None:
    if re.fullmatch(r"rel_unique_[0-9a-f]{32}", name):
        # Only the owning trigger functions maintain unique field projections.
        return
    connection.exec_driver_sql(
        f"GRANT {_runtime_access(name)} ON TABLE {table} TO {runtime}"
    )


def _grant_workflow_authoring(
    connection: Connection, name: str, table: str, publisher: str, runtime: str
) -> None:
    if name == "mp_workflow":
        connection.exec_driver_sql(
            f"GRANT INSERT (id, name, revision, draft_json), "
            f"UPDATE (name, revision, draft_json, updated_at) ON {table} TO {publisher}"
        )
        connection.exec_driver_sql(
            f"GRANT UPDATE (revision, updated_at, published_version_id, active, "
            f"activation_generation) ON {table} TO {runtime}"
        )
    elif name == "mp_workflow_action":
        connection.exec_driver_sql(
            f"GRANT INSERT (id, revision, definition_json), "
            f"UPDATE (revision, definition_json) ON {table} TO {publisher}"
        )


def _table_grants(  # noqa: PLR0913 - one deployment ownership/grant context.
    connection: Connection,
    roles: ApplicationRoles,
    schema: str,
    name: str,
    table_owner: str,
    owner: str,
    system_tables: frozenset[str],
) -> None:
    quote = connection.dialect.identifier_preparer.quote_identifier
    runtime, publisher = quote(roles.runtime), quote(roles.publisher)
    table = f"{quote(schema)}.{quote(name)}"
    publish_owned = name in _PUBLISHER_OWNED or (
        name.startswith(("record_", "rel_"))
        and name not in system_tables | {"record_identity"}
    )
    if publish_owned and table_owner != roles.publisher:
        connection.exec_driver_sql(f"ALTER TABLE {table} OWNER TO {publisher}")
    elif not publish_owned and table_owner == roles.publisher:
        connection.exec_driver_sql(f"ALTER TABLE {table} OWNER TO {quote(owner)}")
    connection.exec_driver_sql(f"REVOKE ALL ON TABLE {table} FROM PUBLIC, {runtime}")
    columns = ", ".join(
        quote(column["name"])
        for column in inspect(connection).get_columns(name, schema=schema)
    )
    # Table-level REVOKE does not revoke old column-level grants. Reconcile both
    # before adding the intentionally narrow session/counter permissions.
    connection.exec_driver_sql(
        f"REVOKE SELECT ({columns}), INSERT ({columns}), UPDATE ({columns}), "  # noqa: S608 - every identifier is dialect-quoted.
        f"REFERENCES ({columns}) ON TABLE {table} FROM PUBLIC, {runtime}, {publisher}"
    )
    if not publish_owned:
        connection.exec_driver_sql(f"REVOKE ALL ON TABLE {table} FROM {publisher}")
    _grant_runtime_access(connection, name, table, runtime)
    if name == "mp_registry_object":
        connection.exec_driver_sql(
            f"GRANT UPDATE (untitled_counter) ON TABLE {table} TO {runtime}"
        )
    if name == "mp_contact_field_issue":
        # Runtime may resolve/report an existing receipt, never forge its
        # record/field identity, original value or matching hash.
        connection.exec_driver_sql(
            f"GRANT UPDATE (resolved, reported, task_id) ON TABLE {table} TO {runtime}"
        )
    if name == "mp_access_schema":
        connection.exec_driver_sql(
            f"GRANT UPDATE (policy_revision) ON TABLE {table} TO {runtime}"
        )
    if not publish_owned and name not in _PRIVATE_CREDENTIALS:
        connection.exec_driver_sql(
            f"GRANT {_publisher_access(name)} ON TABLE {table} TO {publisher}"
        )
    _grant_workflow_authoring(connection, name, table, publisher, runtime)
    if name == "auth_session":
        connection.exec_driver_sql(
            f"GRANT UPDATE (last_seen_at, idle_expires_at) ON {table} TO {publisher}"
        )
    if name == "record_identity":
        connection.exec_driver_sql(
            f"GRANT UPDATE (version, updated_at) ON {table} TO {publisher}"
        )


def apply_grants(
    connection: Connection,
    roles: ApplicationRoles,
    definitions: Sequence[ObjectDefinition],
) -> None:
    """Reconcile ownership/grants after migration, inside its caller's transaction."""
    owner, schema = deployment_role_context(connection, roles)
    # Index dependencies belong to the deployment owner. Neither application
    # process has database CREATE permission to install extensions on first use.
    ensure_trigram_extension(connection)
    protected = definitions
    if inspect(connection).has_table(factory_schema_table.name):
        baseline = load_factory_baseline_sync(connection)
        if baseline is not None:
            protected_by_key = {
                definition.key: definition for definition in definitions
            }
            protected_by_key.update(
                {definition.key: definition for definition in baseline.retired}
            )
            protected = tuple(protected_by_key.values())
    system_tables = frozenset(
        "record_" + definition.key
        for definition in protected
        if definition.persistence == "system"
    )
    quote = connection.dialect.identifier_preparer.quote_identifier
    namespace, runtime, publisher = map(quote, (schema, roles.runtime, roles.publisher))
    database = connection.scalar(text("SELECT current_database()"))
    if not isinstance(database, str):
        raise DatabaseRoleError
    tables = list(
        connection.execute(
            text(
                "SELECT c.relname, pg_get_userbyid(c.relowner) FROM pg_class c "
                "JOIN pg_namespace n ON n.oid=c.relnamespace "
                "WHERE n.nspname=:schema AND c.relkind IN ('r','p')"
            ),
            {"schema": schema},
        )
    )
    if not {row[0] for row in tables} >= _PUBLISHER_OWNED or any(
        not str(row[0]).startswith(("mp_", "record_", "rel_", "auth_", "access_"))
        or row[1] not in {owner, roles.publisher}
        for row in tables
    ):
        message = "Role grants require a complete dedicated application schema"
        raise DatabaseRoleError(message)
    for role in (roles.runtime, roles.publisher):
        record = connection.execute(
            text(
                "SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, "
                "rolbypassrls FROM pg_roles WHERE rolname=:role"
            ),
            {"role": role},
        ).one_or_none()
        member = connection.scalar(
            text(
                "SELECT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r "
                "ON r.oid=m.member WHERE r.rolname=:role)"
            ),
            {"role": role},
        )
        owns_namespace = connection.scalar(
            text(
                "SELECT EXISTS (SELECT 1 FROM pg_namespace n JOIN pg_roles r "
                "ON r.oid=n.nspowner WHERE r.rolname=:role) OR EXISTS "
                "(SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba "
                "WHERE r.rolname=:role)"
            ),
            {"role": role},
        )
        runtime_owns = role == roles.runtime and connection.scalar(
            text(
                "SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_roles r "
                "ON r.oid=c.relowner WHERE r.rolname=:role)"
            ),
            {"role": role},
        )
        if record is None or any(record) or member or owns_namespace or runtime_owns:
            message = "Prepare separate unprivileged application roles before grants"
            raise DatabaseRoleError(message)
    connection.exec_driver_sql(
        f"REVOKE CREATE, TEMPORARY ON DATABASE {quote(database)} FROM PUBLIC, "
        f"{runtime}, {publisher}"
    )
    connection.exec_driver_sql(
        f"GRANT CONNECT ON DATABASE {quote(database)} TO {runtime}, {publisher}"
    )
    connection.exec_driver_sql(
        f"REVOKE ALL ON SCHEMA {namespace} FROM PUBLIC, {runtime}, {publisher}"
    )
    connection.exec_driver_sql(
        f"GRANT USAGE ON SCHEMA {namespace} TO {runtime}, {publisher}"
    )
    connection.exec_driver_sql(f"GRANT CREATE ON SCHEMA {namespace} TO {publisher}")
    for row in tables:
        _table_grants(
            connection, roles, schema, str(row[0]), str(row[1]), owner, system_tables
        )
    connection.exec_driver_sql(
        f"REVOKE ALL ON ALL SEQUENCES IN SCHEMA {namespace} "
        f"FROM PUBLIC, {runtime}, {publisher}"
    )
    connection.exec_driver_sql(
        f"GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {namespace} "
        f"TO {runtime}, {publisher}"
    )
    # Only publisher creates future dynamic tables. Deploy reruns apply_grants for
    # new service storage, so owner defaults never grant broad access to secrets.
    for creator in (quote(owner), publisher):
        connection.exec_driver_sql(
            f"ALTER DEFAULT PRIVILEGES FOR ROLE {creator} IN SCHEMA {namespace} "
            "REVOKE ALL ON TABLES FROM PUBLIC"
        )
    connection.exec_driver_sql(
        f"ALTER DEFAULT PRIVILEGES FOR ROLE {publisher} IN SCHEMA {namespace} "
        f"GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {runtime}"
    )
    connection.exec_driver_sql(
        f"ALTER DEFAULT PRIVILEGES FOR ROLE {publisher} IN SCHEMA {namespace} "
        f"GRANT USAGE, SELECT ON SEQUENCES TO {runtime}"
    )
    install_system_capabilities(connection, roles.runtime, roles.publisher, protected)
