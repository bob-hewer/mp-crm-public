from uuid import UUID, uuid4

from sqlalchemy import RowMapping, case, cast, func, insert, select, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import insert as pg_insert

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.workflows.definition_codec import decode_definition
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.executions import published_definition
from mp_crm.orm.workflows.publication_runtime import WorkflowPublicationRuntime
from mp_crm.orm.workflows.tables import actions, name_sequence, versions, workflows
from mp_crm.records.errors import fail_conflict, fail_not_found


def _call_trigger(value: object) -> dict[str, object] | None:
    if not is_string_object(value):
        return None
    source = value.get("config")
    config: dict[str, object] = {}
    if is_string_object(source):
        if value.get("kind") == "subworkflow":
            config["inputs"] = source.get("inputs", [])
        action = source.get("action")
        if is_string_object(action):
            config["action"] = {"scope": action.get("scope", "record")}
    return {
        "kind": value["kind"],
        "object_key": value.get("object_key"),
        "config": config,
    }


def _public(row: RowMapping) -> dict[str, object]:
    return {
        "id": str(row["id"]),
        "name": str(row["name"]),
        "revision": int(row["revision"]),
        "active": bool(row["active"]),
        "draft": decode_definition(str(row["draft_json"])),
        "publishedVersionId": str(row["published_version_id"])
        if row["published_version_id"]
        else None,
    }


class WorkflowRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow
        self._publication: WorkflowPublicationRuntime | None = None

    def configure_publication(self, publication: WorkflowPublicationRuntime) -> None:
        self._publication = publication

    async def next_default_name(self) -> str:
        value = await self._uow.session.scalar(select(name_sequence.next_value()))
        return f"Untitled-{value:02d}"

    async def list(self) -> tuple[dict[str, object], ...]:
        result = await self._uow.session.execute(
            select(
                workflows,
                cast(versions.c.definition_json, JSONB)["trigger"].label(
                    "published_trigger"
                ),
            )
            .outerjoin(versions, versions.c.id == workflows.c.published_version_id)
            .order_by(workflows.c.updated_at.desc())
        )
        return tuple(
            {
                **_public(row),
                "publishedTrigger": _call_trigger(row["published_trigger"]),
            }
            for row in result.mappings()
        )

    async def get(self, workflow_id: UUID) -> dict[str, object]:
        row = (
            (
                await self._uow.session.execute(
                    select(workflows).where(workflows.c.id == workflow_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_not_found("Workflow not found")
        return _public(row)

    async def save(
        self, workflow_id: UUID, expected_revision: int, name: str, draft_json: str
    ) -> dict[str, object]:
        if expected_revision == 0:
            statement = (
                pg_insert(workflows)
                .values(id=workflow_id, name=name, revision=1, draft_json=draft_json)
                .on_conflict_do_nothing()
                .returning(workflows)
            )
        else:
            statement = (
                update(workflows)
                .where(
                    workflows.c.id == workflow_id,
                    workflows.c.revision == expected_revision,
                )
                .values(
                    name=name,
                    revision=expected_revision + 1,
                    draft_json=draft_json,
                    updated_at=func.clock_timestamp(),
                )
                .returning(workflows)
            )
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        if row is None:
            fail_conflict("Workflow was changed; reload before saving")
        return _public(row)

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
            fail_conflict("Publish the workflow before changing its activation")
        return PublishedWorkflow(
            row["id"],
            workflow_id,
            published_definition(row),
            active=bool(row["active"]),
            activation_generation=int(row["activation_generation"]),
        )

    async def set_active(
        self, workflow_id: UUID, expected_revision: int, *, active: bool
    ) -> dict[str, object]:
        row = (
            (
                await self._uow.session.execute(
                    update(workflows)
                    .where(
                        workflows.c.id == workflow_id,
                        workflows.c.revision == expected_revision,
                        workflows.c.published_version_id.is_not(None),
                    )
                    .values(
                        active=active,
                        activation_generation=workflows.c.activation_generation + 1,
                        revision=expected_revision + 1,
                        updated_at=func.clock_timestamp(),
                    )
                    .returning(workflows)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_conflict("Workflow was changed; reload before changing its activation")
        if self._publication is not None:
            self._uow.defer_after_success(self._publication.changed)
        return _public(row)

    async def publish(
        self,
        workflow_id: UUID,
        expected_revision: int,
        definition_json: str,
        checksum: str,
    ) -> dict[str, object]:
        version_id = uuid4()
        definition = decode_definition(definition_json)
        trigger = definition.get("trigger")
        config = trigger.get("config") if is_string_object(trigger) else None
        first_active = (
            not is_string_object(config) or config.get("enabled") is not False
        )
        row = (
            (
                await self._uow.session.execute(
                    update(workflows)
                    .where(
                        workflows.c.id == workflow_id,
                        workflows.c.revision == expected_revision,
                    )
                    .values(
                        published_version_id=version_id,
                        active=case(
                            (workflows.c.published_version_id.is_(None), first_active),
                            else_=workflows.c.active,
                        ),
                        revision=expected_revision + 1,
                        updated_at=func.clock_timestamp(),
                    )
                    .returning(workflows)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_conflict("Workflow was changed; reload before publishing")
        await self._uow.session.execute(
            insert(versions).values(
                id=version_id,
                workflow_id=workflow_id,
                definition_json=definition_json,
                checksum=checksum,
            )
        )
        if self._publication is not None:
            self._uow.defer_after_success(self._publication.changed)
        return _public(row)

    async def list_actions(self) -> tuple[dict[str, object], ...]:
        rows = await self._uow.session.execute(select(actions).order_by(actions.c.id))
        return tuple(_action_public(row) for row in rows.mappings())

    async def get_action(self, action_id: UUID) -> dict[str, object]:
        row = (
            (
                await self._uow.session.execute(
                    select(actions).where(actions.c.id == action_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_not_found("Action not found")
        return _action_public(row)

    async def save_action(
        self, action_id: UUID, revision: int, definition_json: str
    ) -> dict[str, object]:
        statement = (
            pg_insert(actions)
            .values(id=action_id, revision=1, definition_json=definition_json)
            .on_conflict_do_nothing()
            .returning(actions)
            if revision == 0
            else update(actions)
            .where(actions.c.id == action_id, actions.c.revision == revision)
            .values(revision=revision + 1, definition_json=definition_json)
            .returning(actions)
        )
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        if row is None:
            fail_conflict("Action was changed; reload before saving")
        if self._publication is not None:
            self._uow.defer_after_success(self._publication.changed)
        return _action_public(row)


def _action_public(row: RowMapping) -> dict[str, object]:
    return {
        "id": str(row["id"]),
        "revision": int(row["revision"]),
        "definition": json_object(str(row["definition_json"])),
    }
