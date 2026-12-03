from uuid import UUID

from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Index,
    LargeBinary,
    MetaData,
    String,
    Table,
    UniqueConstraint,
    Uuid,
)
from sqlalchemy.dialects.postgresql import ARRAY

from mp_crm.records.storage import identity_table

METADATA = MetaData()
subscriptions = Table(
    "mp_integration_event_subscription",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "owner_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column("object_key", String(63), nullable=False),
    Column("event_types", ARRAY(String(32)), nullable=False),
    Column("webhook_url", String(2048), nullable=False),
    Column("encrypted_secret", LargeBinary, nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("idempotency_key", String(128)),
    Column("request_hash", String(64)),
    UniqueConstraint(
        "owner_id", "idempotency_key", name="mp_integration_subscription_replay"
    ),
)
Index("mp_integration_subscription_owner", subscriptions.c.owner_id)
Index("mp_integration_subscription_object", subscriptions.c.object_key)
