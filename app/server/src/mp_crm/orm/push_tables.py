from uuid import UUID

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    MetaData,
    String,
    Table,
    Uuid,
    select,
)
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.records.storage import identity_table, user_notifications

METADATA = MetaData()
push_key = Table(
    "mp_push_vapid_key",
    METADATA,
    Column("singleton", Boolean, primary_key=True),
    Column("pem", LargeBinary, nullable=False),
)
subscriptions = Table(
    "mp_push_subscription",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "recipient",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        nullable=False,
        index=True,
    ),
    Column("endpoint", String(2048), nullable=False, unique=True),
)
deliveries = Table(
    "mp_push_delivery",
    METADATA,
    Column(
        "subscription_id",
        Uuid[UUID],
        ForeignKey(subscriptions.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "notice_id",
        Uuid[UUID],
        ForeignKey(user_notifications.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("available_at", DateTime(timezone=True), nullable=False),
    Column("attempt", Integer, nullable=False, server_default="0"),
)
Index("ix_mp_push_available", deliveries.c.available_at)


async def install_push(connection: AsyncConnection) -> None:
    await connection.run_sync(METADATA.create_all)
    if await connection.scalar(select(push_key.c.singleton)) is None:
        private = ec.generate_private_key(ec.SECP256R1())
        pem = private.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        await connection.execute(
            insert(push_key).values(singleton=True, pem=pem).on_conflict_do_nothing()
        )
