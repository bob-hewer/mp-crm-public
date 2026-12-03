"""One bounded result contract for effect adapters, persistence and history."""

from mp_crm.core.execution.json_codec import json_object, record_json
from mp_crm.core.workflows.execution_models import MAX_CHECKPOINT_BYTES


def encode_output(value: object) -> str:
    return record_json({"value": value}, maximum_bytes=MAX_CHECKPOINT_BYTES)


def decode_output(encoded: str) -> object:
    return json_object(encoded, record=True, maximum_bytes=MAX_CHECKPOINT_BYTES)[
        "value"
    ]
