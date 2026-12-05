"""Dump-stable CHECK signatures preserve the actual service compatibility guard."""

import pytest

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment_state import (
    canonical_index_definition,
    canonical_service_definition,
)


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
        (
            "scope::text = ANY (ARRAY['all'::character varying, "
            "'own'::character varying]::text[])"
        ),
        (
            "scope::text = ANY (ARRAY['all'::character varying::text, "
            "'own'::character varying::text])"
        ),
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
        (
            "scope::text = ANY (ARRAY['all'::character varying(1), "
            "'own'::character varying(1)])"
        ),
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


def indexed_definition(index: dict[str, object]) -> str:
    parts: tuple[object, ...] = ([], {}, [], [], [], [index])
    return repr(parts)


@pytest.mark.parametrize("included", [[], ["tenant_id"]])
def test_index_reflection_versions_preserve_existing_contract(
    included: list[str],
) -> None:
    legacy: dict[str, object] = {
        "name": "ix_example",
        "unique": False,
        "column_names": ["id"],
        "include_columns": included,
        "dialect_options": {
            "postgresql_where": "(id IS NOT NULL)",
            "postgresql_include": included,
        },
    }
    modern = {key: value for key, value in legacy.items() if key != "include_columns"}
    expected = indexed_definition(legacy)

    assert canonical_index_definition(modern) == legacy
    assert canonical_service_definition(indexed_definition(modern)) == expected
    assert canonical_service_definition(expected) == expected
    assert "include_columns" not in modern


@pytest.mark.parametrize(
    "change",
    [
        {"unique": True},
        {"column_names": ["other"]},
        {"include_columns": ["unexpected"]},
        {"dialect_options": {"postgresql_include": []}},
        {
            "dialect_options": {
                "postgresql_include": ["tenant_id"],
                "postgresql_where": "(id IS NOT NULL)",
            },
        },
        {
            "dialect_options": {
                "postgresql_include": [],
                "postgresql_where": "(id IS NULL)",
            },
        },
        {
            "dialect_options": {
                "postgresql_include": [],
                "postgresql_where": "(id IS NOT NULL)",
                "postgresql_using": "hash",
            },
        },
    ],
)
def test_index_normalization_does_not_hide_schema_drift(
    change: dict[str, object],
) -> None:
    index: dict[str, object] = {
        "name": "ix_example",
        "unique": False,
        "column_names": ["id"],
        "dialect_options": {
            "postgresql_where": "(id IS NOT NULL)",
            "postgresql_include": [],
        },
    }
    expected = canonical_service_definition(indexed_definition(index))
    changed = canonical_service_definition(indexed_definition({**index, **change}))
    assert changed != expected
