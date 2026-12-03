"""Project resolver capability without leaking inaccessible rule operands."""

from copy import deepcopy

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.options.rule_conditions import option_rules
from mp_crm.options.rules import needs_resolver
from mp_crm.records.models import FieldDefinition


def option_metadata(
    decision: RecordDecision, field: FieldDefinition
) -> dict[str, object]:
    result: dict[str, object] = (
        {"optionResolver": True} if needs_resolver(field) else {}
    )
    public_config = deepcopy(field.config)
    if public_config.pop("pipelinePolicyRevision", None) is not None:
        result["config"] = public_config
    if "optionRules" in field.config:
        try:
            for rule in option_rules(field.config["optionRules"], decision.definition):
                decision.validate_query(rule.parsed, None)
        except AccessDeniedError:
            public_config.pop("optionRules", None)
            result.update(config=public_config, optionsUnavailable=True)
    return result
