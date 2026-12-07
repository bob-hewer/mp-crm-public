"""One JSON representation for all generic records, including system entities."""

from mp_crm.records.codec import encode
from mp_crm.records.field_catalogue import ENVELOPE_KEYS, record_envelope_value
from mp_crm.records.models import RecordResult


def record_payload(record: RecordResult) -> dict[str, object]:
    service = set(record.external_service_fields)
    expression_numbers = {
        key: number
        for key, number in record.expression_numbers.items()
        if key in record.values and key not in service
    }
    expression_copies = {
        key: copies
        for key, copies in record.expression_copies.items()
        if key in expression_numbers
    }
    return {
        **({"expressionNumbers": expression_numbers} if expression_numbers else {}),
        **({"expressionCopies": expression_copies} if expression_copies else {}),
        **(
            {
                "pendingCalculations": [
                    key for key in record.pending_calculations if key in record.values
                ]
            }
            if record.pending_calculations
            else {}
        ),
        **(
            {
                "referencePresentation": {
                    "open": record.reference_presentation.open,
                    "hasImage": record.reference_presentation.has_image,
                    **(
                        {"color": record.reference_presentation.color}
                        if record.reference_presentation.color is not None
                        else {}
                    ),
                }
            }
            if record.reference_presentation is not None
            else {}
        ),
        **(
            {
                "relationPreviews": {
                    key: None
                    if preview is None
                    else {
                        "items": [record_payload(item) for item in preview.items],
                        "total": preview.total,
                        "complete": preview.complete,
                        "atVersion": preview.at_version,
                        "policyRevision": preview.policy_revision,
                        "modelRevision": preview.model_revision,
                        "dependencies": list(preview.dependencies),
                    }
                    for key, preview in record.relation_previews.items()
                }
            }
            if record.relation_previews is not None
            else {}
        ),
        **(
            {
                "referenceLabel": record.reference_label,
                "referenceReadable": record.reference_readable,
            }
            if record.reference_label is not None
            else {}
        ),
        **(
            {
                "subtaskCounts": {
                    "total": record.subtask_counts.total,
                    "completed": record.subtask_counts.completed,
                }
            }
            if record.subtask_counts is not None
            else {}
        ),
        "administrativePermissions": list(record.administrative_permissions),
        "objectKey": record.object_key,
        "id": str(record.id),
        "version": record.version,
        "modelRevision": record.model_revision,
        **{
            key: encode(record_envelope_value(record, key))
            for key in ENVELOPE_KEYS
            if key not in record.hidden_envelope_fields
        },
        "deletedAt": encode(record.deleted_at),
        "values": {
            **{
                key: encode(value)
                for key, value in record.values.items()
                if key not in service
            },
            **(
                {
                    "_service": {
                        key: encode(record.values[key])
                        for key in record.external_service_fields
                        if key in record.values
                    }
                }
                if service
                else {}
            ),
        },
    }
