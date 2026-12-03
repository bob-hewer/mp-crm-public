"""Pinned editor JSON is accepted intact while unsupported attributes fail."""

import pytest

from mp_crm.fields.rich_text import MAX_LINK_TITLE_LENGTH, document
from mp_crm.records.codec import decode, encode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from tests.rich_text_fixture import editor_document


def test_actual_editor_document_survives_field_codec_without_changes() -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "EditorExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "body": {"type": "rich_text"},
            },
        }
    )
    body = editor_document()
    assert document(body) is body
    field = definition.field("body")
    assert encode(decode(field, body)) == body


def _link_document(attributes: dict[str, object]) -> dict[str, object]:
    return {
        "type": "doc",
        "content": [
            {
                "type": "paragraph",
                "content": [
                    {
                        "type": "text",
                        "text": "Record",
                        "marks": [
                            {
                                "type": "link",
                                "attrs": {"href": "https://example.test", **attributes},
                            }
                        ],
                    }
                ],
            }
        ],
    }


@pytest.mark.parametrize("title", [None, "", "Подсказка", "x" * MAX_LINK_TITLE_LENGTH])
def test_link_title_is_preserved(title: object) -> None:
    body = _link_document({"title": title})
    assert document(body) is body


@pytest.mark.parametrize(
    "attributes",
    [
        {"title": "x" * (MAX_LINK_TITLE_LENGTH + 1)},
        {"title": True},
        {"title": 123},
        {"title": {}},
        {"title": []},
        {"title": None, "onclick": "alert(1)"},
        {"title": None, "style": "color: red"},
    ],
)
def test_invalid_link_titles_and_unknown_attributes_are_rejected(
    attributes: dict[str, object],
) -> None:
    with pytest.raises(ValueValidationError):
        document(_link_document(attributes))
