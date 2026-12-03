"""Check a record's action scope with SQL before mutations, including restore."""

from dataclasses import replace
from itertools import batched
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import RecordAction
from mp_crm.records.errors import fail_conflict, fail_not_found
from mp_crm.records.models import RecordResult
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import TaskWorkspaceSelection


class RecordScope:
    def __init__(self, reader: RecordReader) -> None:
        self._reader = reader

    async def fence_versions(
        self,
        decision: RecordDecision,
        records: list[tuple[UUID, int]],
        action: RecordAction,
        *,
        archived: bool = False,
    ) -> None:
        decision.require("read")
        decision.require(action)
        # Deterministic identity order also prevents competing selections from
        # locking overlapping rows in opposite order across chunks.
        for group in batched(sorted(records), 1000, strict=False):
            expected = dict(group)
            versions = await self._reader.lock_versions(
                decision.definition.key,
                tuple(expected),
                decision.selection("read", action),
                include_archived=archived,
            )
            if versions.keys() != expected.keys():
                fail_not_found("Record was not found")
            if versions != expected:
                fail_conflict("A selected record changed; reload before continuing")

    async def require_many(
        self,
        decision: RecordDecision,
        record_ids: tuple[UUID, ...],
        *actions: RecordAction,
        archived: bool = False,
    ) -> None:
        visible = await self.visible_ids(
            decision, record_ids, *actions, archived=archived
        )
        if visible != set(record_ids):
            fail_not_found("Record was not found")

    async def visible_ids(
        self,
        decision: RecordDecision,
        record_ids: tuple[UUID, ...],
        *actions: RecordAction,
        archived: bool = False,
    ) -> set[UUID]:
        decision.require("read")
        for action in actions:
            decision.require(action)
        visible: set[UUID] = set()
        for ids in batched(tuple(dict.fromkeys(record_ids)), 100, strict=False):
            visible.update(
                await self._reader.visible_ids(
                    decision.definition.key,
                    ids,
                    decision.selection("read", *actions),
                    include_archived=archived,
                )
            )
        return visible

    async def require(  # noqa: PLR0913 - action scope with explicit lock/read projection
        self,
        decision: RecordDecision,
        record_id: UUID,
        action: RecordAction,
        *,
        archived: bool = False,
        lock: bool = False,
        projection: RecordProjection | None = None,
        workspace: TaskWorkspaceSelection | None = None,
    ) -> RecordResult:
        decision.require("read")
        decision.require(action)
        return await self._reader.get(
            decision.definition.key,
            record_id,
            selection=replace(
                decision.selection("read", action), task_workspace=workspace
            ),
            include_archived=archived,
            lock=lock,
            projection=projection,
        )
