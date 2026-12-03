"""Shared ordered rules, explicit snapshots and retained option semantics."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.options.availability import OptionAvailability
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.options.sources import OptionItem, OptionSourceSnapshot
from mp_crm.pipelines.options import PipelineOptions
from mp_crm.records.condition_inputs import ConditionInputs
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.models import ObjectDefinition, RecordResult
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    from mp_crm.pipelines.store import PipelineStore
    from mp_crm.records.reader import RecordReader


def document(*, input_name: str = "current") -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "OptionExample",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "amount": {"type": "integer"},
            "choice": {
                "type": "enum",
                "config": {
                    "options": ["a", "b", "old"],
                    "optionRules": [
                        {
                            "conditions": [{"field": "amount", "op": "eq", "value": 1}],
                            "optionKeys": ["a"],
                            "input": input_name,
                        },
                        {
                            "conditions": [{"field": "amount", "op": "gt", "value": 0}],
                            "optionKeys": ["b"],
                        },
                    ],
                },
            },
            "choices": {"type": "multi_enum", "config": {"options": ["a", "b", "old"]}},
        },
    }


def decision(*, input_name: str = "current") -> RecordDecision:
    definition = parse_definition(document(input_name=input_name))
    source = OptionSourceSnapshot(
        "catalog",
        str(uuid4()),
        "c" * 64,
        tuple(
            OptionItem(uuid4(), key, key.upper(), index, key != "old", "#607d8b")
            for index, key in enumerate(("a", "b", "old"))
        ),
    )
    choice_rules = definition.field("choice").config["optionRules"]
    definition = replace(
        definition,
        fields=tuple(
            replace(
                field,
                option_source=source,
                config=field.config | {"optionRules": choice_rules},
            )
            if field.key in {"choice", "choices"}
            else field
            for field in definition.fields
        ),
    )
    return RecordDecision(
        definition, crm_policy(1, ()), administrator=True, actor_id=uuid4()
    )


def row(definition: ObjectDefinition, *, amount: int = 1) -> RecordResult:
    now = datetime.now(UTC)
    return RecordResult(
        definition.key,
        uuid4(),
        1,
        now,
        now,
        None,
        {"name": "Example", "amount": amount, "choice": "a", "choices": ("a", "old")},
    )


def resolver() -> OptionAvailability:
    reader = cast("RecordReader", None)
    return OptionAvailability(
        reader, ConditionInputs(reader), PipelineOptions(cast("PipelineStore", None))
    )


def test_first_match_source_order_and_no_match_use_all_active() -> None:
    async def scenario() -> None:
        access = decision()
        options = resolver()
        field = access.definition.field("choice")
        first = await options.resolve(access, field, None, {"amount": 1})
        assert first.allowed == {"a"}
        second = await options.resolve(access, field, None, {"amount": 2})
        assert second.allowed == {"b"}
        fallback = await options.resolve(access, field, None, {"amount": 0})
        assert fallback.allowed == {"a", "b"}
        history = await options.resolve(access, field, None, {}, "filter")
        assert [
            item["key"]
            for item in cast("list[dict[str, object]]", history.payload()["items"])
        ] == ["a", "b", "old"]

    asyncio.run(scenario())


def test_explicit_current_and_persisted_inputs_differ_for_same_draft() -> None:
    async def scenario() -> None:
        options = resolver()
        current = decision()
        persisted = decision(input_name="persisted")
        draft: dict[str, object] = {"amount": 2}
        assert (
            await options.resolve(
                current,
                current.definition.field("choice"),
                row(current.definition),
                draft,
            )
        ).allowed == {"b"}
        assert (
            await options.resolve(
                persisted,
                persisted.definition.field("choice"),
                row(persisted.definition),
                draft,
            )
        ).allowed == {"a"}

    asyncio.run(scenario())


def test_retained_multi_values_and_reselection() -> None:
    async def scenario() -> None:
        access, options = decision(), resolver()
        current = row(access.definition)
        await options.validate(
            access, current, {"amount": 2, "choice": "a", "choices": ["a", "old", "b"]}
        )
        changed = replace(
            current,
            values=current.values | {"amount": 2, "choice": None, "choices": ("b",)},
        )
        rejected: tuple[dict[str, object], ...] = (
            {"choice": "a"},
            {"choices": ["b", "old"]},
            {"choices": ["a", "b"]},
        )
        for draft in rejected:
            with pytest.raises(OptionUnavailableError):
                await options.validate(access, changed, draft)
        selected = await options.resolve(
            access, access.definition.field("choice"), current, {"amount": 2}
        )
        selected_item = cast("list[dict[str, object]]", selected.payload()["selected"])[
            0
        ]
        assert selected_item["key"] == "a"
        assert selected_item["selectable"] is False

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "rule",
    [
        {"conditions": [], "optionKeys": ["missing"]},
        {"conditions": [{"field": "missing", "op": "is_null"}], "optionKeys": []},
        {"conditions": [], "optionKeys": [], "input": "client"},
        {"conditions": [], "optionKeys": ["a", "a"]},
    ],
)
def test_rule_schema_rejects_unknown_keys_dependencies_and_input(
    rule: dict[str, object],
) -> None:
    source = document()
    fields = cast("dict[str, dict[str, object]]", source["fields"])
    cast("dict[str, object]", fields["choice"]["config"])["optionRules"] = [rule]
    with pytest.raises(DefinitionError):
        parse_definition(source)
