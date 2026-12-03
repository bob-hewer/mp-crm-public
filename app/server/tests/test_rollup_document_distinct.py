"""Rich text COUNT DISTINCT uses structural JSON document equality."""

from mp_crm.calculations.engine import aggregate_value


def test_count_distinct_documents_ignores_object_key_order() -> None:
    assert (
        aggregate_value(
            "count_distinct",
            (
                {"type": "doc", "content": [{"type": "text", "text": "one"}]},
                {"content": [{"text": "one", "type": "text"}], "type": "doc"},
                {"type": "doc", "content": [{"type": "text", "text": "two"}]},
                None,
            ),
        )
        == 2  # noqa: PLR2004 - two structurally distinct documents
    )
