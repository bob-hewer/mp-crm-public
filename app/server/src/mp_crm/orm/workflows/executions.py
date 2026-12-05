"""Run checkpoints and queue-linked step history share the existing UoW."""

from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from functools import lru_cache
from itertools import batched
from time import monotonic
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from pydantic import JsonValue
from sqlalchemy import (
    RowMapping,
    Select,
    String,
    case,
    cast,
    func,
    insert,
    literal_column,
    select,
    tuple_,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import insert as pg_insert

from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import (
    ExecutionHistoryExpiredError,
    ExecutionValidationError,
)
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.workflows.actions import (
    Action,
    action_scope,
    configured_action,
    published_action_payloads,
)
from mp_crm.core.workflows.checkpoints import (
    StoredCheckpoint,
    decode_checkpoint,
    encode_checkpoint,
    parse_checkpoint,
)
from mp_crm.core.workflows.definition import Definition, Graph
from mp_crm.core.workflows.execution_models import (
    MAX_CHECKPOINT_BYTES,
    CompletedTransition,
    InvocationReceipt,
    PublishedWorkflow,
    WorkflowRun,
)
from mp_crm.core.workflows.machine import Checkpoint, current_node
from mp_crm.core.workflows.output_codec import decode_output, encode_output
from mp_crm.orm.calculations.locking import is_read_operation
from mp_crm.orm.execution.tables import attempts, audit, events, jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.publication_runtime import WorkflowPublicationRuntime
from mp_crm.orm.workflows.tables import (
    actions,
    published_object_key,
    published_trigger_kind,
    runs,
    steps,
    versions,
    workflows,
)
from mp_crm.orm.workflows.terminal import effective_finished_at, effective_status
from mp_crm.records.errors import fail_conflict, fail_not_found, fail_value

if TYPE_CHECKING:
    from sqlalchemy.sql.elements import ColumnElement

_MAX_CACHED_DEFINITION_CHARACTERS = 65_536
_MAX_VERSION_TEMPLATES = 64
_VERSION_TEMPLATE_SECONDS = 60


def _validated_definition(source: str, checksum: str) -> Definition:
    definition = Definition.model_validate_json(source)
    if definition.checksum() != checksum:
        fail_value("Published workflow checksum mismatch")
    return definition


_definition_template = lru_cache(maxsize=64)(_validated_definition)


def published_definition(row: RowMapping | Mapping[str, object]) -> Definition:
    source, checksum = str(row["definition_json"]), str(row["checksum"])
    if len(source) > _MAX_CACHED_DEFINITION_CHARACTERS:
        return _validated_definition(source, checksum)
    # Current publication/version selection remains authoritative SQL. Exact
    # content and checksum fence this pure validation cache, including rollback
    # and malformed rows. Never expose the template's mutable nested configs.
    return _definition_template(source, checksum).model_copy(deep=True)


def _encode(checkpoint: Checkpoint, version_id: UUID) -> str:
    encoded = encode_checkpoint(checkpoint, version_id)
    if len(encoded.encode()) > MAX_CHECKPOINT_BYTES:
        fail_value("Workflow checkpoint exceeds its storage limit")
    return encoded


def _query() -> Select[*tuple[object, ...]]:
    return (
        select(
            runs,
            versions.c.definition_json,
            versions.c.checksum,
            effective_status().label("effective_status"),
            effective_finished_at().label("effective_finished_at"),
        )
        .join(versions, versions.c.id == runs.c.version_id)
        .outerjoin(jobs, jobs.c.id == runs.c.job_id)
    )


@dataclass
class _PublicationActors:
    values: dict[tuple[UUID, UUID], UUID | None] = field(
        default_factory=dict[tuple[UUID, UUID], UUID | None]
    )


class WorkflowExecutionRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow
        self._prepared: PreparedWorkflowCatalogue | None = None
        self._publication: WorkflowPublicationRuntime | None = None
        self._templates: OrderedDict[
            tuple[UUID, str, str], tuple[float, Definition]
        ] = OrderedDict()

    async def _run(self, row: RowMapping) -> WorkflowRun:
        if row["history_purged_at"] is not None:
            raise ExecutionHistoryExpiredError
        definition = published_definition(row)
        stored = parse_checkpoint(str(row["checkpoint_json"]))
        children: dict[tuple[UUID, UUID], Graph] = {}
        if isinstance(stored, StoredCheckpoint):
            pins = {f.call.version_id for f in stored.frames if f.call}
            if pins:
                result = await self._uow.session.execute(
                    select(versions).where(versions.c.id.in_(pins))
                )
                children = {
                    (child["workflow_id"], child["id"]): published_definition(
                        child
                    ).graph
                    for child in result.mappings()
                }
        checkpoint = decode_checkpoint(
            stored, row["version_id"], definition.graph, children
        )
        status = str(row["effective_status"])
        return WorkflowRun(
            row["id"],
            row["workflow_id"],
            row["version_id"],
            row["actor_id"],
            int(row["revision"]),
            checkpoint,
            row["job_id"],
            status,
            str(row["request_hash"]),
            row["created_at"],
            row["effective_finished_at"],
            definition.trigger.kind,
        )

    def configure_prepared(self, catalogue: PreparedWorkflowCatalogue) -> None:
        """Composition root enables this only with the shared publication gate."""
        self._prepared = catalogue

    def configure_publication(self, publication: WorkflowPublicationRuntime) -> None:
        self._publication = publication

    async def publication_actor(
        self, workflow_id: UUID, version_id: UUID
    ) -> UUID | None:
        """Exact version proof through the existing immutable, indexed audit owner."""
        session = self._uow.session
        cache = session.info.get("mp_crm_publication_actors")
        if not isinstance(cache, _PublicationActors):
            cache = _PublicationActors()
            session.info["mp_crm_publication_actors"] = cache
        key = (workflow_id, version_id)
        if key in cache.values:
            return cache.values[key]
        rows = tuple(
            (
                await self._uow.session.execute(
                    select(audit.c.context_json)
                    .where(
                        audit.c.object_key == "Workflow",
                        audit.c.record_id == workflow_id,
                        audit.c.event_type == "workflow.published",
                        cast(audit.c.details_json, JSONB)["versionId"].astext
                        == str(version_id),
                    )
                    .order_by(audit.c.sequence)
                    .limit(2)
                )
            ).scalars()
        )
        if len(rows) != 1:
            cache.values[key] = None
            return None
        try:
            result = ExecutionContext.decode(rows[0]).effective_user_id
        except ExecutionValidationError:
            result = None
        cache.values[key] = result
        return result

    async def legacy_physical_delete(
        self,
        event_id: UUID,
        object_key: str,
        record_id: UUID,
        payload: dict[str, JsonValue],
    ) -> bool:
        """Only exact immutable pre-trash-format physical-delete occurrences."""
        stored = await self._uow.session.scalar(
            select(events.c.payload_json).where(
                events.c.id == event_id,
                events.c.event_type == "record.delete",
                events.c.object_key == object_key,
                events.c.record_id == record_id,
            )
        )
        if stored is None:
            return False
        previous = json_object(stored)
        return (
            previous.get("version") == 1
            and "origin" not in previous
            and "lifecycle" not in previous
            and canonical_json(previous) == canonical_json(payload)
        )

    async def published_actions(
        self,
        object_key: str,
        surface: str,
    ) -> tuple[dict[str, object], ...]:
        if self._publication is not None and is_read_operation(self._uow.session):
            return (await self._publication.current()).actions(object_key, surface)
        if self._prepared is not None and is_read_operation(self._uow.session):
            return self._prepared.actions(object_key, surface)
        return tuple(
            payload
            for version in await self.published_matching(object_key, ("action",))
            for placement, payload in published_action_payloads(version)
            if placement == action_scope(surface)
        )

    async def published_all(self) -> tuple[PublishedWorkflow, ...]:
        return await self._published_many(
            select(versions, workflows.c.active, workflows.c.activation_generation)
            .join(workflows, workflows.c.published_version_id == versions.c.id)
            .order_by(workflows.c.id)
        )

    async def published_matching(
        self, object_key: str, kinds: tuple[str, ...]
    ) -> tuple[PublishedWorkflow, ...]:
        if self._publication is not None and is_read_operation(self._uow.session):
            return (await self._publication.current()).matching(object_key, kinds)
        if self._prepared is not None and is_read_operation(self._uow.session):
            return self._prepared.matching(object_key, kinds)
        return await self._published_matching_source(object_key, kinds)

    async def _published_matching_source(
        self,
        object_key: str,
        kinds: tuple[str, ...],
    ) -> tuple[PublishedWorkflow, ...]:
        if "action" in kinds:
            # Action ownership/object/scope is current catalogue configuration.
            # Prepared reads use the same resolver without source queries.
            candidates = await self._published_many(
                select(versions, workflows.c.active, workflows.c.activation_generation)
                .join(workflows, workflows.c.published_version_id == versions.c.id)
                .where(published_trigger_kind.in_(kinds))
                .order_by(workflows.c.id)
            )
            return tuple(
                item
                for item in candidates
                if item.definition.trigger.object_key == object_key
            )
        # PostgreSQL proves both current membership and exact tuple identity.
        # Snapshot references survive concurrent eviction during the SQL await.
        # Short residency bounds xmin reuse; checksum also fences restored rows.
        # These templates contain no actor decision, session or execution state.
        now = monotonic()
        cached = {
            key: value[1]
            for key, value in self._templates.items()
            if now - value[0] < _VERSION_TEMPLATE_SECONDS
            and value[1].trigger.object_key == object_key
            and value[1].trigger.kind in kinds
        }
        proof = literal_column("mp_workflow_version.xmin::text", String())
        source: ColumnElement[str | None] = versions.c.definition_json
        if cached:
            source = case(
                (
                    tuple_(versions.c.id, proof, versions.c.checksum).in_(
                        tuple(cached)
                    ),
                    None,
                ),
                else_=source,
            )
        statement = (
            select(
                versions.c.id,
                versions.c.workflow_id,
                versions.c.checksum,
                proof.label("tuple_revision"),
                source.label("definition_json"),
                workflows.c.active,
                workflows.c.activation_generation,
            )
            .join(workflows, workflows.c.published_version_id == versions.c.id)
            .where(
                published_object_key == object_key,
                published_trigger_kind.in_(kinds),
            )
            .order_by(workflows.c.id)
        )
        rows = (await self._uow.session.execute(statement)).mappings()
        result: list[PublishedWorkflow] = []
        pending: list[tuple[tuple[UUID, str, str], Definition]] = []
        for row in rows:
            key = (row["id"], str(row["tuple_revision"]), str(row["checksum"]))
            if row["definition_json"] is None:
                definition = cached[key].model_copy(deep=True)
            else:
                definition = published_definition(row)
                if (
                    len(str(row["definition_json"]))
                    <= _MAX_CACHED_DEFINITION_CHARACTERS
                ):
                    pending.append((key, definition.model_copy(deep=True)))
            result.append(
                PublishedWorkflow(
                    row["id"],
                    row["workflow_id"],
                    definition,
                    active=bool(row["active"]),
                    activation_generation=int(row["activation_generation"]),
                )
            )
        if pending:

            async def fill() -> None:
                for key, template in pending:
                    self._templates[key] = (monotonic(), template)
                    self._templates.move_to_end(key)
                while len(self._templates) > _MAX_VERSION_TEMPLATES:
                    self._templates.popitem(last=False)

            self._uow.defer_after_success(fill)
        return await self._current_actions(tuple(result))

    async def _current_actions(
        self, candidates: tuple[PublishedWorkflow, ...]
    ) -> tuple[PublishedWorkflow, ...]:
        references = {
            UUID(str(item.definition.trigger.config["actionId"]))
            if "actionId" in item.definition.trigger.config
            else item.workflow_id
            for item in candidates
            if item.definition.trigger.kind == "action"
        }
        if not references:
            return candidates
        rows = (
            await self._uow.session.execute(
                select(actions).where(actions.c.id.in_(references))
            )
        ).mappings()
        catalogue = {
            row["id"]: Action.model_validate_json(str(row["definition_json"]))
            for row in rows
        }
        return tuple(configured_action(item, catalogue) for item in candidates)

    async def _published_many(
        self, statement: Select[*tuple[object, ...]]
    ) -> tuple[PublishedWorkflow, ...]:
        rows = (await self._uow.session.execute(statement)).mappings()
        result: list[PublishedWorkflow] = []
        for row in rows:
            definition = published_definition(row)
            result.append(
                PublishedWorkflow(
                    row["id"],
                    row["workflow_id"],
                    definition,
                    active=bool(row["active"]),
                    activation_generation=int(row["activation_generation"]),
                )
            )
        return await self._current_actions(tuple(result))

    async def accepts_pipeline_hook(self, workflow_id: UUID, object_key: str) -> bool:
        # Bind drafts before first publication. Once published the running trigger
        # stays authoritative even when the administrator edits the next draft.
        definition = cast(
            func.coalesce(versions.c.definition_json, workflows.c.draft_json), JSONB
        )
        match = await self._uow.session.scalar(
            select(workflows.c.id)
            .outerjoin(versions, versions.c.id == workflows.c.published_version_id)
            .where(
                workflows.c.id == workflow_id,
                definition.op("#>>")(literal_column("'{trigger,kind}'"))
                == "pipeline_transition",
                definition.op("#>>")(literal_column("'{trigger,object_key}'"))
                == object_key,
            )
        )
        return match is not None

    async def published(self, workflow_id: UUID) -> PublishedWorkflow:
        row = (
            (
                await self._uow.session.execute(
                    select(
                        versions, workflows.c.active, workflows.c.activation_generation
                    )
                    .join(workflows, workflows.c.published_version_id == versions.c.id)
                    .where(workflows.c.id == workflow_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_not_found("Workflow has no published version")
        definition = published_definition(row)
        return (
            await self._current_actions(
                (
                    PublishedWorkflow(
                        row["id"],
                        workflow_id,
                        definition,
                        active=bool(row["active"]),
                        activation_generation=int(row["activation_generation"]),
                    ),
                )
            )
        )[0]

    async def version(self, version_id: UUID) -> PublishedWorkflow:
        row = (
            (
                await self._uow.session.execute(
                    select(versions).where(versions.c.id == version_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_not_found("Workflow version not found")
        definition = published_definition(row)
        return PublishedWorkflow(row["id"], row["workflow_id"], definition)

    async def replay_receipt(
        self, actor_id: UUID, key: str
    ) -> InvocationReceipt | None:
        row = (
            await self._uow.session.execute(
                select(
                    runs.c.id,
                    runs.c.request_hash,
                    runs.c.history_purged_at,
                    runs.c.version_id,
                    effective_status().label("status"),
                )
                .outerjoin(jobs, jobs.c.id == runs.c.job_id)
                .where(runs.c.actor_id == actor_id, runs.c.idempotency_key == key)
            )
        ).one_or_none()
        return (
            InvocationReceipt(
                row.id,
                row.request_hash,
                row.history_purged_at is not None,
                row.status,
                row.version_id,
            )
            if row
            else None
        )

    async def replay(
        self, actor_id: UUID, key: str, request_hash: str | None = None
    ) -> WorkflowRun | None:
        row = (
            (
                await self._uow.session.execute(
                    _query().where(
                        runs.c.actor_id == actor_id, runs.c.idempotency_key == key
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        if (
            row is not None
            and request_hash is not None
            and row["request_hash"] != request_hash
        ):
            fail_conflict("Idempotency key was already used with different input")
        return await self._run(row) if row is not None else None

    async def create(
        self,
        version: PublishedWorkflow,
        actor_id: UUID,
        key: str,
        request_hash: str,
        checkpoint: Checkpoint,
    ) -> WorkflowRun:
        run_id = uuid4()
        result = await self._uow.session.execute(
            pg_insert(runs)
            .values(
                id=run_id,
                workflow_id=version.workflow_id,
                version_id=version.id,
                actor_id=actor_id,
                idempotency_key=key,
                request_hash=request_hash,
                revision=1,
                checkpoint_json=_encode(checkpoint, version.id),
                status=checkpoint.status,
            )
            .on_conflict_do_nothing()
            .returning(runs.c.id)
        )
        if result.scalar_one_or_none() is None:
            fail_conflict(
                "Workflow invocation was concurrently created; retry the same key"
            )
        return await self.get(run_id)

    async def get(self, run_id: UUID, *, lock: bool = False) -> WorkflowRun:
        statement = _query().where(runs.c.id == run_id)
        if lock:
            statement = statement.with_for_update(of=runs)
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        if row is None:
            fail_not_found("Workflow run not found")
        return await self._run(row)

    async def for_job(self, job_id: UUID, *, lock: bool = False) -> WorkflowRun | None:
        """Only the current delivery owns the run; historical jobs cannot cancel it."""
        statement = _query().where(runs.c.job_id == job_id)
        if lock:
            statement = statement.with_for_update(of=runs)
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        return None if row is None else await self._run(row)

    async def page(
        self, workflow_id: UUID, limit: int, offset: int
    ) -> tuple[dict[str, object], ...]:
        checkpoint = cast(runs.c.checkpoint_json, JSONB)
        result = await self._uow.session.execute(
            select(
                runs.c.id,
                runs.c.workflow_id,
                runs.c.version_id,
                runs.c.actor_id,
                runs.c.revision,
                runs.c.job_id,
                runs.c.created_at,
                effective_status().label("status"),
                effective_finished_at().label("finished_at"),
                checkpoint["transitions"].as_integer().label("transitions"),
                checkpoint["result"].label("result"),
            )
            .outerjoin(jobs, jobs.c.id == runs.c.job_id)
            .where(
                runs.c.workflow_id == workflow_id, runs.c.history_purged_at.is_(None)
            )
            .order_by(runs.c.created_at.desc(), runs.c.id)
            .limit(limit)
            .offset(offset)
        )
        return tuple(
            {
                "id": str(row["id"]),
                "workflowId": str(row["workflow_id"]),
                "versionId": str(row["version_id"]),
                "actorId": str(row["actor_id"]),
                "revision": row["revision"],
                "status": row["status"],
                "transitions": row["transitions"],
                "jobId": str(row["job_id"]) if row["job_id"] else None,
                "result": row["result"],
                "createdAt": row["created_at"].isoformat(),
                "finishedAt": row["finished_at"].isoformat()
                if row["finished_at"]
                else None,
            }
            for row in result.mappings()
        )

    async def attach_job(self, run: WorkflowRun, job_id: UUID) -> None:
        row = (
            await self._uow.session.execute(
                update(runs)
                .where(
                    runs.c.id == run.id,
                    runs.c.revision == run.revision,
                    runs.c.job_id.is_(None),
                )
                .values(job_id=job_id)
                .returning(
                    func.pg_notify("mp_crm_workflow_ready", "")
                    if run.revision == 1
                    else runs.c.id
                )
            )
        ).first()
        if row is None:
            fail_conflict("Workflow run changed before scheduling")
        node = current_node(run.checkpoint)
        await self._uow.session.execute(
            insert(steps).values(
                id=uuid4(),
                run_id=run.id,
                revision=run.revision,
                transition=run.checkpoint.transitions,
                node_id=node.id,
                node_kind=node.kind,
                iteration_json=canonical_json(
                    {
                        "frames": [
                            {"nodeId": frame.node_id, "index": frame.index}
                            for frame in run.checkpoint.frames
                        ]
                    }
                ),
                config_json=canonical_json(node.config),
                job_id=job_id,
            )
        )

    async def checkpoint(
        self,
        run: WorkflowRun,
        checkpoint: Checkpoint,
        output: JsonValue = None,
        following: tuple[CompletedTransition, ...] = (),
    ) -> WorkflowRun:
        row = (
            await self._uow.session.execute(
                update(runs)
                .where(runs.c.id == run.id, runs.c.revision == run.revision)
                .values(
                    checkpoint_json=_encode(checkpoint, run.version_id),
                    revision=run.revision + 1 + len(following),
                    status=checkpoint.status,
                    job_id=run.job_id if checkpoint.status == "waiting" else None,
                    finished_at=func.clock_timestamp()
                    if checkpoint.status in {"succeeded", "cancelled", "failed"}
                    else None,
                )
                .returning(runs.c.finished_at)
            )
        ).one_or_none()
        if row is None:
            fail_conflict("Workflow checkpoint changed")
        if checkpoint.transitions > run.checkpoint.transitions:
            await self._uow.session.execute(
                update(steps)
                .where(
                    steps.c.run_id == run.id,
                    steps.c.job_id == run.job_id,
                    steps.c.transition == run.checkpoint.transitions,
                )
                .values(output_json=encode_output(output))
            )
        offset = run.revision + 1
        for group in batched(following, 500, strict=False):
            await self._uow.session.execute(
                insert(steps).values(
                    [
                        {
                            "id": uuid4(),
                            "run_id": run.id,
                            "job_id": run.job_id,
                            "revision": revision,
                            "transition": step.transition,
                            "node_id": step.node.id,
                            "node_kind": step.node.kind,
                            "config_json": canonical_json(step.node.config),
                            "iteration_json": canonical_json(
                                {
                                    "frames": [
                                        {"nodeId": node_id, "index": index}
                                        for node_id, index in step.iteration
                                    ]
                                }
                            ),
                            "output_json": encode_output(step.output),
                        }
                        for revision, step in enumerate(group, start=offset)
                    ]
                )
            )
            offset += len(group)
        # The UPDATE owns the revision fence and returns its database timestamp.
        # Re-reading the same row needlessly decoded/validated an entire state
        # that the trusted machine has just produced in this transaction.
        return replace(
            run,
            revision=run.revision + 1 + len(following),
            checkpoint=checkpoint,
            status=checkpoint.status,
            job_id=run.job_id if checkpoint.status == "waiting" else None,
            finished_at=row[0],
        )

    async def steps(
        self, run_id: UUID, limit: int, offset: int
    ) -> tuple[dict[str, object], ...]:
        rows = (
            await self._uow.session.execute(
                select(
                    steps,
                    jobs.c.status,
                    attempts.c.epoch,
                    attempts.c.outcome,
                    attempts.c.failure_code,
                    attempts.c.failure_message,
                    attempts.c.started_at,
                    attempts.c.ended_at,
                )
                .join(jobs, jobs.c.id == steps.c.job_id)
                .outerjoin(attempts, attempts.c.job_id == jobs.c.id)
                .where(steps.c.run_id == run_id)
                .order_by(steps.c.revision, attempts.c.epoch)
                .limit(limit)
                .offset(offset)
            )
        ).mappings()
        return tuple(
            {
                "id": str(row["id"]),
                "nodeId": row["node_id"],
                "kind": row["node_kind"],
                "revision": row["revision"],
                "transition": row["transition"],
                "iteration": json_object(str(row["iteration_json"]))["frames"],
                "config": json_object(str(row["config_json"])),
                "jobId": str(row["job_id"]),
                "status": row["status"],
                "epoch": row["epoch"],
                "outcome": row["outcome"],
                "failureCode": row["failure_code"],
                "failureMessage": row["failure_message"],
                "output": decode_output(str(row["output_json"]))
                if row["output_json"]
                else None,
                "startedAt": row["started_at"].isoformat()
                if row["started_at"]
                else None,
                "endedAt": row["ended_at"].isoformat() if row["ended_at"] else None,
            }
            for row in rows
        )
