"""Shared empty-value semantics for scalar and collection field inputs."""

from mp_crm.core.contracts.value_shapes import is_object_array, is_object_tuple


def is_empty_value(value: object) -> bool:
    """Recognize clears without enumerating field types or treating 0/False as empty.

    Lists are wire collections; tuples are their decoded representation.
    Structured objects retain their own validation and content semantics.
    """
    return (
        value is None
        or value == ""
        or ((is_object_array(value) or is_object_tuple(value)) and not value)
    )
