"""Dump-stable CHECK signatures preserve the actual service compatibility guard."""

import pytest

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment_state import canonical_service_definition


def definition(sql: str) -> str:
    parts: tuple[object, ...] = (
        [],
        {},
        [],
        [],
        [{"name": "scope", "sqltext": sql}],
        [],
    )
    return repr(parts)


@pytest.mark.parametrize(
    "sql",
    [
        "scope::text = ANY (ARRAY['all'::character varying, "
        "'own'::character varying]::text[])",
        "scope::text = ANY (ARRAY['all'::character varying::text, "
        "'own'::character varying::text])",
        "scope::text = ANY (ARRAY['all'::text, 'own'::text])",
    ],
)
def test_literal_text_array_reparse_has_one_signature(sql: str) -> None:
    expected = definition("scope::text = ANY (ARRAY['all', 'own'])")
    assert canonical_service_definition(definition(sql)) == expected
    assert canonical_service_definition(expected) == expected


@pytest.mark.parametrize(
    "sql",
    [
        "scope::text = ANY (ARRAY['all', 'denied'])",
        "scope = ANY (ARRAY['all', 'own'])",
        "scope::text <> ALL (ARRAY['all', 'own'])",
        "scope::text = ANY (ARRAY['all'::character varying(1), "
        "'own'::character varying(1)])",
        "scope::text = ANY (ARRAY[value::text, 'own'::text])",
        "scope::text = ANY (ARRAY['all', 'own']::character(1)[])",
    ],
)
def test_actual_values_types_expressions_and_operators_remain_distinct(
    sql: str,
) -> None:
    expected = definition("scope::text = ANY (ARRAY['all', 'own'])")
    assert canonical_service_definition(definition(sql)) != expected


def test_sql_quote_escaping_is_preserved() -> None:
    sql = "scope::text = ANY (ARRAY['it''s own'::character varying]::text[])"
    expected = definition("scope::text = ANY (ARRAY['it''s own'])")
    assert canonical_service_definition(definition(sql)) == expected
    literal = "scope = 'ARRAY[''all'',''own'']::text[]'"
    assert canonical_service_definition(definition(literal)) == definition(literal)


@pytest.mark.parametrize(
    "value", ["invalid", "__import__('os')", "()", "([],{},[],[],{},[])"]
)
def test_invalid_stored_definition_fails_closed(value: str) -> None:
    with pytest.raises(IdentitySchemaError, match="Invalid installed service"):
        canonical_service_definition(value)
