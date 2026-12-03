"""Project computed results using the result field's own permission."""

from mp_crm.calculations.preview import CalculationPreview
from mp_crm.core.access.decision import RecordDecision
from mp_crm.records.codec import encode
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference


class CalculationVisibility:
    async def project(
        self, decision: RecordDecision, record: RecordResult
    ) -> RecordResult:
        return decision.public_record(record)

    async def preview(
        self,
        decision: RecordDecision,
        _root: RecordReference,
        preview: CalculationPreview,
    ) -> dict[str, object]:
        return {
            key: encode(value)
            for key, value in preview.values.items()
            if decision.field_readable(key)
        }
