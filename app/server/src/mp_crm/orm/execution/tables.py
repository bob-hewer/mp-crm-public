"""Internal execution structures; no parallel business User/Group/Role schemas."""

from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Identity,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    UniqueConstraint,
    Uuid,
    cast,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB

METADATA = MetaData()
SCHEMA_REVISION = 11
SCHEMA_LOCK = 710920260920
marker = Table(
    "mp_execution_schema",
    METADATA,
    Column("singleton", Integer, primary_key=True),
    Column("revision", Integer, nullable=False),
    CheckConstraint("singleton = 1", name="mp_execution_singleton"),
)
cache_revisions = Table(
    "mp_runtime_cache_revision",
    METADATA,
    Column("domain", String(16), primary_key=True),
    Column("revision", BigInteger, nullable=False),
    Column("transaction_id", Text),
    CheckConstraint(
        "domain IN ('metadata','ui','workflow','preferences','identity')",
        name="mp_cache_revision_domain",
    ),
    CheckConstraint("revision > 0", name="mp_cache_revision_positive"),
)
runtime_state = Table(
    "mp_execution_runtime",
    METADATA,
    Column("singleton", Boolean, primary_key=True),
    Column("generation", BigInteger, nullable=False),
    Column("ready_at", DateTime(timezone=True), nullable=False),
    Column("worker_generation", BigInteger),
    Column("worker_ready_at", DateTime(timezone=True)),
    CheckConstraint("singleton = true", name="mp_runtime_singleton"),
    CheckConstraint("generation > 0", name="mp_runtime_generation"),
    CheckConstraint("worker_generation > 0", name="mp_runtime_worker_generation"),
    CheckConstraint(
        "(worker_generation IS NULL) = (worker_ready_at IS NULL)",
        name="mp_runtime_worker_clock",
    ),
)
audit = Table(
    "mp_audit_entry",
    METADATA,
    Column("sequence", BigInteger, Identity(), primary_key=True),
    Column("id", Uuid[UUID], unique=True, nullable=False),
    Column(
        "occurred_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
    Column("event_type", String(96), nullable=False),
    Column("object_key", String(96), nullable=False),
    Column("record_id", Uuid[UUID]),
    Column("context_json", Text, nullable=False),
    Column("details_json", Text, nullable=False),
)
Index(
    "mp_audit_record_history", audit.c.object_key, audit.c.record_id, audit.c.sequence
)
retention_proof_index = Index(
    "mp_audit_retention_proof",
    audit.c.object_key,
    audit.c.record_id,
    cast(audit.c.context_json, JSONB)["correlationId"].astext,
    cast(audit.c.details_json, JSONB)["relationId"].astext,
    cast(audit.c.details_json, JSONB)["targetId"].astext,
    postgresql_where=audit.c.event_type == "relation.unlink",
)
events = Table(
    "mp_domain_event",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("audit_id", Uuid[UUID], ForeignKey(audit.c.id), unique=True, nullable=False),
    Column("event_type", String(96), nullable=False),
    Column("object_key", String(96), nullable=False),
    Column("record_id", Uuid[UUID]),
    Column("context_json", Text, nullable=False),
    Column("payload_json", Text, nullable=False),
    Column("suppression_reason", String(32)),
    Column(
        "created_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
)
jobs = Table(
    "mp_durable_job",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("handler", String(96), nullable=False),
    Column("handler_version", Integer, nullable=False),
    Column("payload_json", Text, nullable=False),
    Column("context_json", Text, nullable=False),
    Column("processed", Integer, nullable=False, server_default="0"),
    Column("total", Integer),
    Column("dedupe_key", String(220), nullable=False, unique=True),
    Column("request_hash", String(64), nullable=False),
    Column("recipient_key", String(64)),
    Column("status", String(16), nullable=False),
    Column("version", Integer, nullable=False),
    Column("attempts", Integer, nullable=False),
    Column("max_attempts", Integer, nullable=False),
    Column("timeout_seconds", Integer, nullable=False),
    Column("run_at", DateTime(timezone=True), nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("finished_at", DateTime(timezone=True)),
    Column("history_purged_at", DateTime(timezone=True)),
    Column("history_cleanup_pending", Boolean, nullable=False, server_default="false"),
    Column("failure_code", String(32)),
    Column("epoch", Integer, nullable=False),
    Column("lease_token", Uuid[UUID]),
    Column("worker_id", Uuid[UUID]),
    Column("leased_until", DateTime(timezone=True)),
    CheckConstraint(
        "status IN ('queued','running','succeeded','failed','cancelled')",
        name="mp_job_status",
    ),
    CheckConstraint(
        "attempts >= 0 AND attempts <= max_attempts AND max_attempts BETWEEN 1 AND 10",
        name="mp_job_attempts",
    ),
    CheckConstraint(
        (
            "timeout_seconds BETWEEN 1 AND 20 AND epoch >= 0 AND version > "
            "0 AND handler_version > 0"
        ),
        name="mp_job_bounds",
    ),
    CheckConstraint(
        (
            "(status = 'running' AND lease_token IS NOT NULL AND worker_id "
            "IS NOT NULL AND leased_until IS NOT NULL) OR (status <> 'runni"
            "ng' AND lease_token IS NULL AND worker_id IS NULL AND leased_u"
            "ntil IS NULL)"
        ),
        name="mp_job_lease_state",
    ),
)
Index("mp_job_due", jobs.c.status, jobs.c.run_at, jobs.c.created_at)
history_index = Index(
    "mp_job_history_expiry",
    jobs.c.finished_at,
    jobs.c.id,
    postgresql_where=jobs.c.history_purged_at.is_(None),
)
history_pending_index = Index(
    "mp_job_history_retired",
    jobs.c.finished_at,
    jobs.c.id,
    postgresql_where=jobs.c.history_cleanup_pending,
)
attempts = Table(
    "mp_job_attempt",
    METADATA,
    Column("job_id", Uuid[UUID], ForeignKey(jobs.c.id), primary_key=True),
    Column("epoch", Integer, primary_key=True),
    Column("worker_id", Uuid[UUID], nullable=False),
    Column("started_at", DateTime(timezone=True), nullable=False),
    Column("ended_at", DateTime(timezone=True)),
    Column("outcome", String(32), nullable=False),
    Column("failure_code", String(32)),
    Column("failure_message", Text),
    CheckConstraint("epoch > 0", name="mp_attempt_epoch"),
)
receipts = Table(
    "mp_event_delivery",
    METADATA,
    Column("event_id", Uuid[UUID], ForeignKey(events.c.id), primary_key=True),
    Column("subscription", String(96), primary_key=True),
    Column("subscription_version", Integer, primary_key=True),
    Column("job_id", Uuid[UUID], ForeignKey(jobs.c.id), nullable=False),
    UniqueConstraint("job_id", name="mp_delivery_job_unique"),
)
command_replays = Table(
    "mp_command_replay",
    METADATA,
    Column("actor_id", Uuid[UUID], primary_key=True),
    Column("operation", String(96), primary_key=True),
    Column("idempotency_key", String(128), primary_key=True),
    Column("request_hash", String(64), nullable=False),
    Column("response_json", Text, nullable=False),
    Column("expires_at", DateTime(timezone=True), nullable=False),
    Column(
        "created_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
)
Index("mp_command_replay_expiry", command_replays.c.expires_at)
