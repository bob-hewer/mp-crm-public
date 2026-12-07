"""Supported value families and bounded native representation limits."""

GENERATED_TYPES = frozenset({"uuid", "auto_number"})
SCALAR_TYPES = (
    frozenset(
        {
            "short_text",
            "expression",
            "long_text",
            "rich_text",
            "image",
            "attachments",
            "integer",
            "decimal",
            "currency",
            "boolean",
            "date",
            "datetime",
            "duration",
            "enum",
            "multi_enum",
            "url",
            "email",
            "phone",
            "multi_email",
            "multi_phone",
            "multi_url",
            "string_array",
        }
    )
    | GENERATED_TYPES
)
ARRAY_TYPES = frozenset(
    {
        "multi_enum",
        "multi_url",
        "string_array",
        "attachments",
        "multi_email",
        "multi_phone",
    }
)
RELATION_TYPES = frozenset({"relation", "relation_many"})
TEXT_TYPES = (
    frozenset({"short_text", "long_text", "url", "email", "phone", "expression"})
    | GENERATED_TYPES
)
CONTACT_TYPES = frozenset({"email", "phone", "multi_email", "multi_phone"})
ALL_TYPES = SCALAR_TYPES | RELATION_TYPES
SHORT_TEXT_LIMIT = 500  # Preserve the already-applied Python VARCHAR(500) contract.
BIGINT_MIN = -(2**63)
BIGINT_MAX = 2**63 - 1
NUMERIC_INTEGER_DIGITS = 131_072
NUMERIC_FRACTION_DIGITS = 16_383
DURATION_MAX_SECONDS = 315_576_000
MAX_ARRAY_ITEMS = 1000
MAX_ENUM_OPTIONS = 1000
MAX_PRECISION = 12
MAX_LENGTH_CONFIG = 1_000_000


def capabilities(kind: str) -> dict[str, object]:
    """Describe only operations implemented by the current field/query runtime."""
    if kind in {"rich_text", "attachments", "image"}:
        return {"filterOperators": [], "sortable": False, "storage": "column"}
    if kind in RELATION_TYPES:
        return {
            "filterOperators": (
                ["eq", "ne", "in", "not_in", "is_null", "is_not_null"]
                if kind == "relation"
                else ["has", "not_has", "is_null", "is_not_null"]
            ),
            "sortable": False,
            "storage": "relation",
        }
    if kind in ARRAY_TYPES:
        operators = ["eq", "ne", "is_null", "is_not_null"]
    elif kind in TEXT_TYPES:
        operators = [
            "eq",
            "ne",
            "contains",
            "not_contains",
            "starts_with",
            "not_starts_with",
            "ends_with",
            "not_ends_with",
            "in",
            "not_in",
            "is_null",
            "is_not_null",
        ]
    elif kind in {"integer", "decimal", "currency", "date", "datetime", "duration"}:
        operators = [
            "eq",
            "ne",
            "lt",
            "lte",
            "gt",
            "gte",
            "in",
            "not_in",
            "is_null",
            "is_not_null",
        ]
    elif kind == "boolean":
        operators = ["eq", "ne", "in", "not_in", "is_null", "is_not_null"]
    else:
        operators = ["eq", "ne", "in", "not_in", "is_null", "is_not_null"]
    return {
        "filterOperators": operators,
        "sortable": kind not in ARRAY_TYPES,
        "storage": "column",
    }


PHONE_FORMATS = frozenset(
    {"national", "international", "compact", "spaced", "parentheses"}
)
