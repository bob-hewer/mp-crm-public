from uuid import UUID

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    Sequence,
    String,
    Table,
    Text,
    UniqueConstraint,
    Uuid,
    cast,
    func,
    literal_column,
)
from sqlalchemy.dialects.postgresql import JSONB

from mp_crm.orm.execution.tables import jobs

METADATA = MetaData()
workflows = Table(
    "mp_workflow",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("name", String(120), nullable=False),
    Column("revision", Integer, nullable=False),
    Column("draft_json", Text, nullable=False),
    Column("published_version_id", Uuid[UUID]),
    Column(
        "updated_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
    Column("active", Boolean, nullable=False, server_default="false"),
    Column("activation_generation", Integer, nullable=False, server_default="0"),
)
versions = Table(
    "mp_workflow_version",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("workflow_id", Uuid[UUID], ForeignKey(workflows.c.id), nullable=False),
    Column("definition_json", Text, nullable=False),
    Column("checksum", String(64), nullable=False),
    Column(
        "created_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
)
published_object_key = cast(versions.c.definition_json, JSONB).op("#>>")(
    literal_column("'{trigger,object_key}'")
)
published_trigger_kind = cast(versions.c.definition_json, JSONB).op("#>>")(
    literal_column("'{trigger,kind}'")
)
published_event_index = Index(
    "mp_workflow_version_event",
    published_object_key,
    published_trigger_kind,
    _table=versions,
)
published_version_index = Index(
    "mp_workflow_published_version", workflows.c.published_version_id
)

runs = Table(
    "mp_workflow_run",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("workflow_id", Uuid[UUID], ForeignKey(workflows.c.id), nullable=False),
    Column("version_id", Uuid[UUID], ForeignKey(versions.c.id), nullable=False),
    Column("actor_id", Uuid[UUID], nullable=False),
    Column("idempotency_key", String(128), nullable=False),
    Column("request_hash", String(64), nullable=False),
    Column("revision", Integer, nullable=False),
    Column("checkpoint_json", Text, nullable=False),
    Column("status", String(16), nullable=False),
    Column("job_id", Uuid[UUID], ForeignKey(jobs.c.id)),
    Column("finished_at", DateTime(timezone=True)),
    Column("history_purged_at", DateTime(timezone=True)),
    Column("history_cleanup_pending", Boolean, nullable=False, server_default="false"),
    Column(
        "created_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
    UniqueConstraint("actor_id", "idempotency_key", name="mp_workflow_run_invocation"),
    CheckConstraint("revision > 0", name="mp_workflow_run_revision"),
    CheckConstraint(
        "status IN ('running', 'waiting', 'succeeded', 'failed', 'cancelled')",
        name="mp_workflow_run_status",
    ),
)
Index("mp_workflow_run_history", runs.c.workflow_id, runs.c.created_at)
history_indexes = (
    Index(
        "mp_workflow_run_expiry",
        runs.c.finished_at,
        runs.c.id,
        postgresql_where=runs.c.history_purged_at.is_(None),
    ),
    Index("mp_workflow_run_job", runs.c.job_id),
    Index(
        "mp_workflow_run_retired",
        runs.c.history_purged_at,
        runs.c.id,
        postgresql_where=runs.c.history_cleanup_pending,
    ),
)
steps = Table(
    "mp_workflow_step",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("run_id", Uuid[UUID], ForeignKey(runs.c.id), nullable=False),
    Column("revision", Integer, nullable=False),
    Column("transition", Integer, nullable=False),
    Column("node_id", String(64), nullable=False),
    Column("node_kind", String(32), nullable=False),
    Column("iteration_json", Text, nullable=False),
    Column("config_json", Text, nullable=False),
    Column("job_id", Uuid[UUID], ForeignKey(jobs.c.id), nullable=False),
    Column("output_json", Text),
    UniqueConstraint("run_id", "revision", name="mp_workflow_step_revision"),
)

human_tasks = Table(
    "mp_workflow_human_task",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("run_id", Uuid[UUID], ForeignKey(runs.c.id), nullable=False),
    Column("run_revision", Integer, nullable=False),
    Column("assignee_id", Uuid[UUID], nullable=False),
    Column("kind", String(16), nullable=False),
    Column("spec_json", Text, nullable=False),
    Column("status", String(16), nullable=False),
    Column("response_json", Text),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("completed_at", DateTime(timezone=True)),
    UniqueConstraint("run_id", "run_revision", name="mp_workflow_human_transition"),
    CheckConstraint("kind IN ('approval', 'form')", name="mp_workflow_human_kind"),
    CheckConstraint(
        "status IN ('pending', 'completed', 'cancelled')",
        name="mp_workflow_human_status",
    ),
)
Index("mp_workflow_human_inbox", human_tasks.c.assignee_id, human_tasks.c.status)


wait_sources = Table(
    "mp_workflow_wait_source",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "wait_id",
        Uuid[UUID],
        ForeignKey(human_tasks.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column("object_key", String(63), nullable=False),
    Column("record_id", Uuid[UUID], nullable=False),
    UniqueConstraint(
        "object_key", "record_id", "wait_id", name="mp_workflow_wait_source_record"
    ),
)

actions = Table(
    "mp_workflow_action",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("revision", Integer, nullable=False),
    Column("definition_json", Text, nullable=False),
)

name_sequence = Sequence("mp_workflow_name_sequence", metadata=METADATA)
