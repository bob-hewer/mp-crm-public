"""Bound workflow graphs independently of shallow execution job envelopes."""

from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.json_codec import MAX_PAYLOAD_BYTES, json_object, record_json


def encode_definition(source: object) -> str:
    try:
        return record_json(source, maximum_bytes=MAX_PAYLOAD_BYTES)
    except ExecutionValidationError as error:
        msg = f"Invalid workflow definition: {error}"
        raise ExecutionValidationError(msg) from error


def decode_definition(source: str) -> dict[str, object]:
    return json_object(source, record=True, maximum_bytes=MAX_PAYLOAD_BYTES)
