"""Pipeline stages contribute to the shared field option policy."""

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.pipelines.access import readable
from mp_crm.pipelines.store import PipelineStore
from mp_crm.records.models import FieldDefinition, RecordResult


class PipelineOptions:
    def __init__(self, store: PipelineStore) -> None:
        self.store = store

    async def allowed(
        self,
        decision: RecordDecision,
        field: FieldDefinition,
        current: RecordResult | None,
        draft: dict[str, object],
    ) -> frozenset[str] | None:
        if field.config.get("pipelineRole") != "status":
            return None
        _, config = await self.store.get(decision.definition.key)
        if not config.pipelines or config.status_field != field.key:
            return None
        if not decision.field_readable(config.pipeline_field):
            raise AccessDeniedError
        selected = (
            current.values.get(config.pipeline_field)
            if current
            else draft.get(config.pipeline_field)
        )
        model = config.default if selected is None else config.selected(selected)
        if not config.enabled:
            return frozenset(
                {str(current.values[field.key]) if current else model.start.key}
            )
        if current is None:
            return frozenset({model.start.key}) if model.active else frozenset()
        stage = model.stage(str(current.values.get(config.status_field)))
        targets = {
            item.to_stage_id
            for item in model.transitions
            if item.active
            and item.from_stage_id == stage.id
            and readable(item, decision)
        }
        if stage.role in {"success", "failure"}:
            targets.update(
                await self.store.reopen_targets(
                    decision.definition.key, current, model, config
                )
            )
        return frozenset(
            {stage.key}
            | {
                target.key
                for target in model.stages
                if target.id in targets and readable(target, decision)
            }
        )
