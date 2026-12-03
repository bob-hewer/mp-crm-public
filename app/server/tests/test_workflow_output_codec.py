"""Valid adapter results survive persistence/history without widening job JSON."""

import pytest

from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.workflows.execution_models import MAX_CHECKPOINT_BYTES
from mp_crm.core.workflows.output_codec import decode_output, encode_output


@pytest.mark.parametrize("size", [65_536, 70_000, 100_000])
def test_http_output_round_trip(size: int) -> None:
    output: dict[str, object] = {"status": 200, "body": "x" * size, "headers": {}}
    assert decode_output(encode_output(output)) == output
    with pytest.raises(ExecutionValidationError):
        canonical_json({"value": output})


def test_read_page_and_nested_document_round_trip() -> None:
    output: dict[str, object] = {
        "items": [{f"field{field}": "text" for field in range(20)} for _ in range(100)],
        "total": 100,
        "richText": {"type": "doc", "content": [{"type": "text", "text": "ok"}]},
    }
    assert decode_output(encode_output(output)) == output
    with pytest.raises(ExecutionValidationError):
        canonical_json({"value": output})


def test_output_remains_bounded() -> None:
    with pytest.raises(ExecutionValidationError):
        encode_output("x" * MAX_CHECKPOINT_BYTES)
