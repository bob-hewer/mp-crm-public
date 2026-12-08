"""Compose the shared source/rule policy once for query and mutation paths."""

from dishka import Provider, Scope

from mp_crm.options.availability import OptionAvailability
from mp_crm.options.queries import OptionQueries
from mp_crm.options.runtime import OptionRuntime
from mp_crm.pipelines.options import PipelineOptions
from mp_crm.records.condition_inputs import ConditionInputs
from mp_crm.records.field_validation import FieldValidation


def create_option_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide_all(
        ConditionInputs,
        FieldValidation,
        PipelineOptions,
        OptionAvailability,
        OptionRuntime,
        OptionQueries,
    )
    return provider
