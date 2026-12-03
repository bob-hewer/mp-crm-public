"""Object ACL, management rights and independent sharing for named conditions."""

from uuid import UUID

from mp_crm.core.access.administration import permits
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.presentation.filter_presets import (
    FilterPresetRepository,
    Preset,
    PresetChange,
    PresetCopy,
)
from mp_crm.records.errors import ValueValidationError, fail_not_found


class FilterPresets:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        repository: FilterPresetRepository,
    ) -> None:
        self.uow = uow
        self.authorization = authorization
        self.scope = scope
        self.repository = repository

    async def decision(self, actor: UUID, key: str) -> RecordDecision:
        decision = await self.authorization.resolve(actor, key)
        decision.require("read")
        return decision

    @staticmethod
    def manages(decision: RecordDecision) -> bool:
        return decision.administrator or permits(
            decision.policy, "sharedFilters", "update"
        )

    async def catalog(self, actor: UUID, key: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.decision(actor, key)
            manage = self.manages(decision)
            items: list[dict[str, object]] = []
            for item in await self.repository.rows(actor, decision.definition.id):
                try:
                    decision.query_plan(item.filters)
                except (AccessDeniedError, ValueValidationError):
                    continue
                items.append(item.wire(actor, manage=manage))
            return {"items": items, "canManageShared": manage}

        return await self.uow.execute(operation, read=True)

    async def existing(
        self,
        actor: UUID,
        decision: RecordDecision,
        preset_id: UUID,
        *,
        edit: bool = False,
    ) -> Preset:
        rows = await self.repository.rows(
            actor, decision.definition.id, preset_id, lock=True
        )
        if not rows:
            fail_not_found("Filter preset was not found")
        item = rows[0]
        decision.query_plan(item.filters)
        if edit and item.shared and not self.manages(decision):
            raise AccessDeniedError
        return item

    async def save(
        self, actor: UUID, key: str, preset_id: UUID, change: PresetChange
    ) -> None:
        async def operation() -> None:
            decision = await self.decision(actor, key)
            decision.query_plan(change.filters)
            if change.shared and not self.manages(decision):
                raise AccessDeniedError
            if change.expected_version:
                item = await self.existing(actor, decision, preset_id, edit=True)
                if item.shared and not change.shared and item.owner != actor:
                    raise AccessDeniedError
            await self.repository.save(actor, decision.definition.id, preset_id, change)

        await self.uow.execute(operation)

    async def favorite(
        self, actor: UUID, key: str, preset_id: UUID, *, enabled: bool
    ) -> None:
        async def operation() -> None:
            decision = await self.decision(actor, key)
            await self.existing(actor, decision, preset_id)
            await self.repository.favorite(actor, preset_id, enabled=enabled)

        await self.uow.execute(operation)

    async def remove(
        self, actor: UUID, key: str, preset_id: UUID, version: int
    ) -> None:
        async def operation() -> None:
            decision = await self.decision(actor, key)
            await self.existing(actor, decision, preset_id, edit=True)
            await self.repository.remove(preset_id, version)

        await self.uow.execute(operation)

    async def copy(
        self, actor: UUID, key: str, preset_id: UUID, copy: PresetCopy
    ) -> None:
        async def operation() -> None:
            decision = await self.decision(actor, key)
            item = await self.existing(actor, decision, preset_id)
            owner = copy.recipient_id or actor
            if owner != actor:
                users = await self.authorization.resolve(actor, "User", reference=True)
                await self.scope.require(users, owner, "read")
            await self.repository.save(
                owner,
                decision.definition.id,
                copy.id,
                PresetChange(
                    name=item.name,
                    filters=item.filters,
                    shared=False,
                    incremental=item.incremental,
                    expectedVersion=0,
                ),
            )

        await self.uow.execute(operation)
