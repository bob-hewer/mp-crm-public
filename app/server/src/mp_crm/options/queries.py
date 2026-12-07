"""Revision-fenced read-only option resolution for every record editor."""

import hashlib
import json
from dataclasses import replace
from typing import cast
from uuid import UUID, uuid4

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.record_values import creation_candidate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.json_codec import record_json
from mp_crm.options.availability import OptionAvailability, OptionPurpose
from mp_crm.orm.crm_wip import crm_stage_capacity
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.task_wip import shared_capacity_allowed
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import BoardAdmissionError, fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.writer import RecordWriter

MAX_DRAFT_FIELDS = 256


def typed_draft(
    decision: RecordDecision, values: dict[str, object]
) -> dict[str, object]:
    draft: dict[str, object] = {}
    for key, value in values.items():
        configured = decision.definition.field(key)
        if not decision.field_readable(key):
            raise AccessDeniedError
        draft[key] = (
            value
            if configured.type in {"relation", "relation_many"}
            else encode(decode(replace(configured, required=False), value))
        )
    return draft


class OptionQueries:
    def __init__(  # noqa: PLR0913 - explicit option query dependencies
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        availability: OptionAvailability,
        resources: ResourceStore,
        writer: RecordWriter,
    ) -> None:
        self.resources = resources
        self.writer = writer
        self.uow, self.authorization, self.scope, self.availability = (
            uow,
            authorization,
            scope,
            availability,
        )

    async def resolve(  # noqa: PLR0913 - explicit revision-fenced preview input
        self,
        actor: UUID,
        object_key: str,
        field_key: str,
        model_revision: str,
        values: dict[str, object],
        record_id: UUID | None = None,
        expected_version: int | None = None,
        purpose: OptionPurpose = "select",
        *,
        draft_record_id: UUID | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            if len(values) > MAX_DRAFT_FIELDS:
                fail_value("Option resolution accepts at most 256 fields")
            decision = await self.authorization.resolve(
                actor, object_key, reference=True
            )
            require_model_revision(decision, model_revision)
            decision.require("read")
            field = decision.definition.field(field_key)
            if field.archived or field.type not in {
                "enum",
                "multi_enum",
                "short_text",
                "long_text",
                "url",
                "string_array",
            }:
                fail_value("This field has no selectable options")
            if not decision.field_readable(field_key):
                raise AccessDeniedError
            if purpose == "filter":
                if not field.query_filter:
                    raise AccessDeniedError
                if (
                    values
                    or record_id is not None
                    or expected_version is not None
                    or draft_record_id is not None
                ):
                    fail_value("Filter options do not accept a record draft")
                current = None
                draft: dict[str, object] = {}
            else:
                action = "update" if record_id is not None else "create"
                if not decision.field_writable(field_key, action):
                    raise AccessDeniedError
                decision.validate_values(values, action)
                current = await self._row(decision, record_id, expected_version)
                draft = typed_draft(decision, values)
                if current is None:
                    draft = await self._creation_candidate(
                        decision, draft, actor, draft_record_id
                    )
            result = await self.availability.resolve(
                decision, field, current, draft, purpose
            )
            result = replace(
                result,
                allowed=await self._stage_capacity(
                    decision,
                    current,
                    draft,
                    result.allowed,
                    enabled=purpose != "filter"
                    and field.config.get("pipelineRole") == "status",
                ),
            )
            payload = result.payload()
            stamp = {
                "model": model_revision,
                "actor": str(actor),
                "recordId": str(record_id),
                "version": current.version if current else None,
                "draft": draft,
                "source": result.source.revision,
                "purpose": purpose,
                "field": field_key,
                "items": sorted(result.allowed),
            }
            payload["contextRevision"] = hashlib.sha256(
                record_json(stamp).encode()
            ).hexdigest()
            # Enforce JSON-compatible response independently of caller serialization.
            return cast("dict[str, object]", json.loads(json.dumps(payload)))

        return await self.uow.execute(operation, read=True)

    async def _creation_candidate(
        self,
        decision: RecordDecision,
        values: dict[str, object],
        actor: UUID,
        draft_record_id: UUID | None,
    ) -> dict[str, object]:
        draft = creation_candidate(decision, values, actor, draft_record_id)
        if draft_record_id is not None:
            reserved, _ = await self.writer.read_generated_draft(
                decision.definition, draft_record_id, actor
            )
            draft.update(reserved)
        return draft

    async def _stage_capacity(
        self,
        decision: RecordDecision,
        current: RecordResult | None,
        draft: dict[str, object],
        keys: frozenset[str],
        *,
        enabled: bool,
    ) -> frozenset[str]:
        if not enabled:
            return keys
        _, config = await self.availability.pipelines.store.get(decision.definition.key)
        if not config.pipelines:
            return keys
        previous = current.values if current else {}
        selected = (
            previous.get(config.pipeline_field)
            if current
            else draft.get(config.pipeline_field)
        )
        pipeline = config.default if selected is None else config.selected(selected)
        record_id = current.id if current else uuid4()
        allowed = set(keys)
        for stage in pipeline.stages:
            if stage.key not in keys or stage.key == previous.get(config.status_field):
                continue
            if not (
                stage.wip_limit
                or stage.wip_limit_per_performer
                or stage.counts_toward_wip
                or (
                    stage.counts_toward_board_wip
                    and (pipeline.wip_limit or pipeline.wip_limit_per_performer)
                )
            ):
                continue
            try:
                persons = await crm_stage_capacity(
                    self.resources,
                    decision.definition.key,
                    record_id,
                    previous,
                    config,
                    pipeline,
                    stage,
                    draft=draft,
                    lock=False,
                )
            except BoardAdmissionError:
                allowed.discard(stage.key)
                continue
            if persons and not await shared_capacity_allowed(
                self.resources, persons, record_id, lock=False
            ):
                allowed.discard(stage.key)
        return frozenset(allowed)

    async def _row(
        self,
        decision: RecordDecision,
        record_id: UUID | None,
        expected_version: int | None,
    ) -> RecordResult | None:
        if record_id is None:
            if expected_version is not None:
                fail_value("expectedVersion requires recordId")
            decision.require("create")
            return None
        current = await self.scope.require(decision, record_id, "update")
        if current.version != expected_version:
            fail_conflict("Record changed; reload before resolving options")
        return current
