"""Compile the browser's synchronous predicate evaluator from the server program."""

import argparse
import json
from pathlib import Path

from mp_crm.fields.catalogue import ALL_TYPES, capabilities
from mp_crm.presentation.analytics import AGGREGATES
from mp_crm.presentation.entity_ui import aggregate_supports
from mp_crm.records.condition_types import condition_types
from mp_crm.records.field_rules import RULE_SOURCE_TYPES
from mp_crm.records.predicate_program import (
    GROUPS,
    MEMBERSHIP,
    PROGRAMS,
    VALUE_PROGRAMS,
)

TARGET = (
    Path(__file__).resolve().parents[2]
    / "client/src/core/filters/predicate-program.json"
)


def source() -> str:
    fields: dict[str, object] = {}
    for key in sorted(ALL_TYPES):
        kind = condition_types.get(key)
        fields[key] = {
            "operators": capabilities(key)["filterOperators"],
            "aggregates": sorted(
                op for op in AGGREGATES if aggregate_supports(op, key)
            ),
            "ruleSource": key in RULE_SOURCE_TYPES,
            "literalOperators": (
                [
                    op
                    for op, (primitive, *_) in PROGRAMS.items()
                    if op
                    not in {
                        "has",
                        "not_has",
                        "has_blocking",
                        "has_task_resource",
                        "not_has_task_resource",
                    }
                    and (primitive not in {"greater", "less"} or kind.ordered)
                    and (primitive not in {"contains", "prefix", "suffix"} or kind.text)
                ]
                if key in RULE_SOURCE_TYPES and kind
                else []
            ),
            **(
                {"family": kind.family, "accepts": sorted(kind.accepts)} if kind else {}
            ),
            **(
                {"elementType": kind.element_type} if kind and kind.element_type else {}
            ),
        }
    return (
        json.dumps(
            {
                "operators": PROGRAMS,
                "groups": GROUPS,
                "values": VALUE_PROGRAMS,
                "membership": MEMBERSHIP,
                "fields": fields,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    if parser.parse_args().check:
        if json.loads(TARGET.read_text(encoding="utf-8")) != json.loads(source()):
            message = "Browser predicate program is out of date"
            raise SystemExit(message)
    else:
        TARGET.write_text(source(), encoding="utf-8", newline="\n")
