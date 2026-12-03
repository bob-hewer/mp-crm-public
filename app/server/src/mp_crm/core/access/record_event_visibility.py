"""Shared current ACL checks against trusted pre-purge relation witnesses."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.execution.context import current_context
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID

if TYPE_CHECKING:
    from collections.abc import Generator, Mapping, Sequence

    from mp_crm.core.access.authorization import RecordAuthorization
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.execution.changes import Change
    from mp_crm.core.execution.context import ExecutionContext
    from mp_crm.records.reader import RecordReader


class DeletedVisibility(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    object_key: str = Field(alias="objectKey")
    record_id: UUID = Field(alias="recordId")
    relation_id: UUID = Field(alias="relationId")
    target_id: UUID = Field(alias="targetId")


type DeletedRecordWitnesses = tuple[dict[str, list[str]], list[DeletedVisibility]]


@dataclass
class _EventVisibilityScope:
    visible: set[tuple[object, ...]] = field(default_factory=set[tuple[object, ...]])
    retention: dict[tuple[object, ...], tuple[bool, tuple[UUID, UUID] | None]] = field(
        default_factory=dict[tuple[object, ...], tuple[bool, tuple[UUID, UUID] | None]]
    )


_VISIBILITY_SCOPE: ContextVar[_EventVisibilityScope | None] = ContextVar(
    "event_visibility_scope", default=None
)


@contextmanager
def event_visibility_scope() -> Generator[None]:
    """Derived values live only during one read-only subscription resolution."""
    token = _VISIBILITY_SCOPE.set(_EventVisibilityScope())
    try:
        yield
    finally:
        _VISIBILITY_SCOPE.reset(token)


def _policy_key(decision: RecordDecision) -> tuple[object, ...]:
    visibility = decision.visibility("read")
    return (
        decision.policy.revision,
        decision.model_revision,
        visibility.unrestricted,
        tuple(
            (match.relation.id, match.target_ids) for match in visibility.alternatives
        ),
    )


async def retention_event_visibility(  # noqa: PLR0913 - trusted maintenance context and current actor
    authorization: RecordAuthorization,
    reader: RecordReader,
    actor: UUID,
    event: Mapping[str, object],
    context: ExecutionContext,
    visibility: DeletedRecordWitnesses,
) -> DeletedRecordWitnesses:
    if (
        context.origin != "maintenance"
        or context.actor_user_id != SYSTEM_USER_ID
        or context.effective_user_id != SYSTEM_USER_ID
    ):
        return visibility
    deleted = {key: list(value) for key, value in visibility[0].items()}
    witnesses = list(visibility[1])
    endpoints = {(str(event["objectKey"]), UUID(str(event["recordId"])))}
    if event["type"] in {"relation.link", "relation.unlink"}:
        endpoints.add((str(event["targetKey"]), UUID(str(event["targetId"]))))
    for object_key, record_id in endpoints:
        decision = await authorization.resolve(actor, object_key)
        decision.require("read")
        removed = str(record_id) in deleted.get(object_key, [])
        cache = _VISIBILITY_SCOPE.get()
        key = (
            actor,
            object_key,
            record_id,
            context.correlation_id,
            removed,
            *_policy_key(decision),
        )
        found = cache.retention.get(key) if cache is not None else None
        if found is None:
            found = await reader.retention_visibility(
                object_key,
                record_id,
                context.correlation_id,
                decision.visibility("read"),
                removed=removed,
            )
            if cache is not None:
                cache.retention[key] = found
        eligible, witness = found
        if eligible:
            if str(record_id) not in deleted.get(object_key, []):
                deleted.setdefault(object_key, []).append(str(record_id))
            if witness is not None:
                witnesses.append(
                    DeletedVisibility(
                        objectKey=object_key,
                        recordId=record_id,
                        relationId=witness[0],
                        targetId=witness[1],
                    )
                )
    return deleted, witnesses


async def project_event_visibility(
    authorization: RecordAuthorization,
    actor: UUID,
    event: Mapping[str, object],
    visibility: DeletedRecordWitnesses,
) -> DeletedRecordWitnesses:
    """Persist only proof required by the current subscriber's row predicate."""
    deleted, witnesses = visibility
    endpoints = {(str(event["objectKey"]), str(event["recordId"]))}
    if event["type"] in {"relation.link", "relation.unlink"}:
        endpoints.add((str(event["targetKey"]), str(event["targetId"])))
    selected: list[DeletedVisibility] = []
    selected_deleted: dict[str, list[str]] = {}
    for object_key, record_id in endpoints:
        if record_id not in deleted.get(object_key, []):
            continue
        selected_deleted.setdefault(object_key, []).append(record_id)
        decision = await authorization.resolve(actor, object_key)
        alternatives = decision.visibility("read").alternatives
        selected.extend(
            witness
            for witness in witnesses
            if witness.object_key == object_key
            and str(witness.record_id) == record_id
            and any(
                witness.relation_id == match.relation.id
                and witness.target_id in match.target_ids
                for match in alternatives
            )
        )
    return selected_deleted, selected


async def require_record_event_visibility(  # noqa: PLR0913 - current ACL inputs and private removal proof
    authorization: RecordAuthorization,
    reader: RecordReader,
    actor: UUID,
    event: Mapping[str, object],
    deleted: dict[str, list[str]],
    witnesses: Sequence[DeletedVisibility],
) -> RecordDecision:
    """Use current SQL row ACL, or trusted witnesses after physical removal."""

    async def visible(object_key: str, record_id: UUID) -> RecordDecision:
        decision = await authorization.resolve(actor, object_key)
        decision.require("read")
        cache = _VISIBILITY_SCOPE.get()
        key = (
            actor,
            object_key,
            record_id,
            current_context().correlation_id,
            *_policy_key(decision),
            str(record_id) in deleted.get(object_key, []),
            tuple(
                (row.relation_id, row.target_id)
                for row in witnesses
                if row.object_key == object_key and row.record_id == record_id
            ),
        )
        if cache is not None and key in cache.visible:
            return decision
        if str(record_id) in deleted.get(object_key, []):
            require_deleted_visibility(decision, object_key, record_id, witnesses)
        elif not await reader.count(
            object_key,
            selection=replace(decision.selection("read"), record_ids=(record_id,)),
            include_archived=True,
        ):
            raise AccessDeniedError
        if cache is not None:
            cache.visible.add(key)
        return decision

    object_key = str(event["objectKey"])
    decision = await visible(object_key, UUID(str(event["recordId"])))
    if event["type"] in {"relation.link", "relation.unlink"}:
        relation = (
            next(
                (
                    item
                    for item in decision.graph.all()
                    if str(item.id) == event["relationId"]
                ),
                None,
            )
            if decision.graph is not None
            else None
        )
        if (
            relation is None
            or relation.source.key != object_key
            or not decision.field_readable(relation.spec.source_field)
        ):
            raise AccessDeniedError
        target_key = str(event["targetKey"])
        relation.target(target_key)
        await visible(target_key, UUID(str(event["targetId"])))
    return decision


def require_deleted_visibility(
    decision: RecordDecision,
    object_key: str,
    record_id: UUID,
    witnesses: Sequence[DeletedVisibility],
) -> None:
    """Same visibility owner for workflow and n8n, using only internal witnesses."""
    decision.require("read")
    visibility = decision.visibility("read")
    if visibility.privacy is not None:
        # A deleted endpoint no longer has complete ownership and membership proof.
        raise AccessDeniedError
    if not visibility.unrestricted and not any(
        witness.object_key == object_key
        and witness.record_id == record_id
        and witness.relation_id == match.relation.id
        and witness.target_id in match.target_ids
        for match in visibility.alternatives
        for witness in witnesses
    ):
        raise AccessDeniedError


def deleted_record_witnesses(
    entries: tuple[tuple[Change, dict[str, object]], ...],
) -> DeletedRecordWitnesses:
    """Capture the existing journal's trusted unlink proof, never a public payload."""
    deleted: dict[str, list[str]] = {}
    for change, _ in entries:
        if change.event_type == "record.purge" and change.record_id is not None:
            deleted.setdefault(change.object_key, []).append(str(change.record_id))
    witnesses: list[DeletedVisibility] = []
    for change, payload in entries:
        if change.event_type == "relation.unlink" and str(
            change.record_id
        ) in deleted.get(change.object_key, []):
            witnesses.append(
                DeletedVisibility(
                    objectKey=change.object_key,
                    recordId=UUID(str(change.record_id)),
                    relationId=UUID(str(payload["relationId"])),
                    targetId=UUID(str(payload["targetId"])),
                )
            )
    return deleted, witnesses
