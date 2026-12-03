"""Private auth storage references the metadata-generated User table by identity."""

from dataclasses import dataclass

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    MetaData,
    Table,
    Uuid,
)

AUTH_REVISION = 4


@dataclass(frozen=True, slots=True)
class AuthenticationTables:
    marker: Table
    sessions: Table
    csrf: Table
    throttle: Table
    invitations: Table
    password_resets: Table


def authentication_tables(user_table: Table) -> AuthenticationTables:
    metadata = MetaData()
    marker = Table(
        "mp_auth_schema",
        metadata,
        Column("revision", Integer, primary_key=True, autoincrement=False),
    )
    sessions = Table(
        "auth_session",
        metadata,
        Column("id", Uuid(as_uuid=True), primary_key=True),
        Column(
            "user_id",
            Uuid(as_uuid=True),
            ForeignKey(user_table.c.record_id, ondelete="RESTRICT"),
            nullable=False,
        ),
        Column("credential_version", BigInteger, nullable=False),
        Column("token_hash", LargeBinary, nullable=False, unique=True),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("last_seen_at", DateTime(timezone=True), nullable=False),
        Column("idle_expires_at", DateTime(timezone=True), nullable=False),
        Column("absolute_expires_at", DateTime(timezone=True), nullable=False),
        Column("revoked_at", DateTime(timezone=True)),
        Column("remember_me", Boolean, nullable=False, server_default="false"),
        CheckConstraint(
            "credential_version > 0", name="auth_session_credential_version"
        ),
        CheckConstraint(
            "octet_length(token_hash) = 32", name="auth_session_token_length"
        ),
        CheckConstraint(
            "idle_expires_at <= absolute_expires_at", name="auth_session_expiry_order"
        ),
    )
    Index("auth_session_user_idx", sessions.c.user_id)
    Index("auth_session_expiry_idx", sessions.c.absolute_expires_at)
    csrf = Table(
        "auth_session_csrf_token",
        metadata,
        Column(
            "session_id",
            Uuid(as_uuid=True),
            ForeignKey(sessions.c.id, ondelete="CASCADE"),
            primary_key=True,
        ),
        Column("token_hash", LargeBinary, primary_key=True),
        Column("created_at", DateTime(timezone=True), nullable=False),
        CheckConstraint("octet_length(token_hash) = 32", name="auth_csrf_token_length"),
    )
    throttle = Table(
        "auth_login_throttle",
        metadata,
        Column("key_hash", LargeBinary, primary_key=True),
        Column("attempt_count", Integer, nullable=False),
        Column("window_started_at", DateTime(timezone=True), nullable=False),
        Column("blocked_until", DateTime(timezone=True)),
        Column("updated_at", DateTime(timezone=True), nullable=False),
        CheckConstraint("attempt_count >= 0", name="auth_throttle_count"),
        CheckConstraint("octet_length(key_hash) = 32", name="auth_throttle_key_length"),
    )
    Index("auth_login_throttle_cleanup_idx", throttle.c.updated_at)
    invitations = Table(
        "auth_invitation",
        metadata,
        Column("token_hash", LargeBinary, primary_key=True),
        Column(
            "user_id",
            Uuid(as_uuid=True),
            ForeignKey(user_table.c.record_id, ondelete="RESTRICT"),
            nullable=False,
            unique=True,
        ),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("expires_at", DateTime(timezone=True), nullable=False),
        Column("consumed_at", DateTime(timezone=True)),
        Column("encrypted_token", LargeBinary),
        CheckConstraint(
            "octet_length(token_hash) = 32", name="auth_invitation_token_length"
        ),
        CheckConstraint("expires_at > created_at", name="auth_invitation_expiry_order"),
    )
    password_resets = Table(
        "auth_password_reset",
        metadata,
        Column("token_hash", LargeBinary, primary_key=True),
        Column(
            "user_id",
            Uuid(as_uuid=True),
            ForeignKey(user_table.c.record_id, ondelete="RESTRICT"),
            nullable=False,
            unique=True,
        ),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("expires_at", DateTime(timezone=True), nullable=False),
        Column("consumed_at", DateTime(timezone=True)),
        Column("credential_version", BigInteger, nullable=False),
        CheckConstraint(
            "octet_length(token_hash) = 32", name="auth_password_reset_token_length"
        ),
        CheckConstraint(
            "expires_at > created_at", name="auth_password_reset_expiry_order"
        ),
        CheckConstraint(
            "credential_version > 0", name="auth_password_reset_credential_version"
        ),
    )
    return AuthenticationTables(
        marker, sessions, csrf, throttle, invitations, password_resets
    )
