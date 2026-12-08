"""Stable application errors for dynamic records."""

from __future__ import annotations

from typing import LiteralString, NoReturn
from uuid import UUID


class RecordError(RuntimeError):
    """Base error safe to present through the administrative CLI."""


class DefinitionError(RecordError):
    """Metadata source is invalid or unsupported."""


class LocalizedDefinitionError(DefinitionError):
    """Field validation at publication, with a safe diagnostic and localized copy."""

    def __init__(
        self,
        key: str,
        diagnostic: str,
        *,
        field: str,
        fields: tuple[str, ...] = (),
        values: tuple[str, ...] | None = None,
    ) -> None:
        self.key = key
        self.field = field
        self.fields = fields
        # The input values from the conflicting records must never be disclosed.
        self.values = (
            list(values)
            if values is not None
            else ([", ".join(fields)] if fields else [])
        )
        super().__init__(diagnostic.format(*self.values))

    def message_details(self) -> dict[str, object]:
        return {
            "key": self.key,
            "values": self.values,
            "field": self.field,
            "row": None,
        }


class FieldValidationDefinitionError(LocalizedDefinitionError):
    def __init__(self, field: str, reason: str) -> None:
        super().__init__(
            "recordFieldValidation",
            "{0}",
            field="rules.validation",
            fields=(field,),
            values=(reason,),
        )


class IndexStorageConflictError(DefinitionError):
    """The installed index storage disagrees with the published metadata."""


class UniqueSetDefinitionError(LocalizedDefinitionError):
    def __init__(self, key: str, diagnostic: str, fields: tuple[str, ...] = ()) -> None:
        super().__init__(key, diagnostic, field="indexes", fields=fields)


class UniqueSetDuplicateError(UniqueSetDefinitionError):
    def __init__(
        self, fields: tuple[str, ...], *, active: bool = True, trashed: bool = False
    ) -> None:
        if active and trashed:
            key = "uniqueSetDuplicateActiveAndTrash"
            reason = (
                "Records with duplicate values for {0} include both active records "
                "and records in the trash."
            )
        elif trashed:
            key = "uniqueSetDuplicateTrash"
            reason = "The records with duplicate values for {0} are all in the trash."
        else:
            key = "uniqueSetDuplicateValues"
            reason = "Existing records have the same combination of values for {0}."
        super().__init__(key, reason, fields)


class UniqueSetProtectedError(UniqueSetDefinitionError):
    def __init__(self, fields: tuple[str, ...]) -> None:
        super().__init__(
            "uniqueSetProtectedFields",
            "Protected storage prevents enforcing uniqueness for {0}.",
            fields,
        )


class ObjectNotFoundError(RecordError):
    """An applied object key does not exist."""


class RecordNotFoundError(RecordError):
    """An active record does not exist for the requested object."""


class TrashRetentionExpiredError(RecordError):
    """The retained record can no longer be restored."""

    def __init__(self) -> None:
        super().__init__("The 100-day retention period expired; restore is unavailable")


class VersionConflictError(RecordError):
    """The supplied optimistic-lock version is stale."""


class RelationCardinalityConflictError(VersionConflictError):
    def __init__(self, relation_id: UUID, *, task_list: bool) -> None:
        self.relation_id = relation_id
        self.label_key = (
            "apiValidationSingleTaskList"
            if task_list
            else "apiValidationUniqueRelation"
        )
        super().__init__(
            "A task can belong to only one list"
            if task_list
            else "A unique relation endpoint is already occupied"
        )


class BoardBookingConflictError(VersionConflictError):
    def __init__(self, resource: str, reason: str) -> None:
        self.details: dict[str, object] = {"resourceId": resource, "reason": reason}
        super().__init__(
            "Запрошенный интервал выходит за рабочий график."
            if reason == "workingHours"
            else "Свободные места на выбранный интервал закончились."
        )


class BoardAdmissionError(VersionConflictError):
    """A configured board or column limit prevents admission."""


class BoardCapacityError(BoardAdmissionError):
    def __init__(self) -> None:
        super().__init__("Достигнут лимит записей в учитываемых колонках доски")


class BoardPerformerCapacityError(BoardAdmissionError):
    def __init__(self) -> None:
        super().__init__("Достигнут лимит записей исполнителя на доске")


class ColumnPerformerCapacityError(BoardAdmissionError):
    def __init__(self) -> None:
        super().__init__("Достигнут лимит записей исполнителя в колонке")


class ColumnCapacityError(BoardAdmissionError):
    def __init__(self, stage: str, limit: int) -> None:
        super().__init__(f"Достигнут лимит записей в колонке «{stage}» ({limit})")


class PerformerCapacityError(VersionConflictError):
    def __init__(self) -> None:
        super().__init__("Достигнут лимит одновременно выполняемой работы исполнителя")


class FutureReservationsError(VersionConflictError):
    def __init__(self) -> None:
        super().__init__(
            "Confirm release of future resource reservations before completion"
        )


class CalendarPlanError(RecordError):
    """The resource calendar owns the planned interval of this task."""


class ModelVersionConflictError(VersionConflictError):
    """The mutation targets an obsolete applied metadata model."""

    def __init__(self) -> None:
        super().__init__("The applied model changed; refresh metadata before saving")


class IdempotencyKeyExpiredError(VersionConflictError):
    """The key cannot safely identify a live command or retained replay."""

    def __init__(self) -> None:
        super().__init__(
            "Idempotency key expired or cannot be safely replayed; check the "
            "previous command outcome before submitting a new command"
        )


class ValueValidationError(RecordError):
    """A record value is not valid for the applied definition."""


class RecordFieldsValidationError(ValueValidationError):
    """Independent field failures collected during one stage of a record write."""

    def __init__(self, errors: tuple[FieldFailure, ...]) -> None:
        self.errors = errors
        super().__init__("; ".join(str(error) for error in errors))


class RelatedDraftValidationError(RecordFieldsValidationError):
    """Identify the submitted child form for an authorized record-field rejection."""

    def __init__(
        self,
        errors: tuple[FieldFailure, ...],
        field_key: str,
        object_key: str,
        record_id: UUID,
    ) -> None:
        super().__init__(errors)
        self.draft = {
            "fieldKey": field_key,
            "objectKey": object_key,
            "recordId": str(record_id),
        }


def require_valid_fields(errors: tuple[FieldFailure, ...]) -> None:
    if len(errors) == 1:
        raise errors[0]
    if errors:
        raise RecordFieldsValidationError(errors)


class RequiredFieldError(ValueValidationError):
    def __init__(
        self,
        field: str,
        *,
        conditional: bool = False,
        relation: bool = False,
        empty: bool = False,
    ) -> None:
        self.field = field
        suffix = " under its current rule" if conditional else ""
        kind = "relation field" if relation else "field"
        problem = "cannot be empty" if empty else "is missing"
        super().__init__(f"Required {kind} '{field}' {problem}{suffix}")


class LocalizedValidationError(ValueValidationError):
    """A fixed UI label and safe parameters with separate technical diagnostics."""

    def __init__(
        self,
        key: str,
        diagnostic: str,
        *values: int | str,
        row: int | None = None,
        field: str | None = None,
    ) -> None:
        super().__init__(diagnostic)
        self.label_key = key
        self.values = values
        self.row = row
        self.field = field

    def message_details(self) -> dict[str, object]:
        return {
            "key": self.label_key,
            "values": list(self.values),
            "row": self.row,
            "field": self.field,
        }


def fail_localized_value(
    key: str, diagnostic: str, *values: int | str, field: str | None = None
) -> NoReturn:
    raise LocalizedValidationError(key, diagnostic, *values, field=field)


class ValidationRuleError(ValueValidationError):
    """Fixed rule and optional schema field, safe to copy into diagnostics."""

    def __init__(self, rule: LiteralString, *, field: str | None = None) -> None:
        self.rule = rule
        self.field = field
        super().__init__(f"Field '{field}' {rule}" if field else rule)


type FieldFailure = LocalizedValidationError | RequiredFieldError | ValidationRuleError


def field_failure(field: str, error: ValueValidationError) -> FieldFailure:
    """Attach the owning control to a diagnostic produced by a nested value codec."""
    if isinstance(
        error, (RequiredFieldError, LocalizedValidationError, ValidationRuleError)
    ):
        return error
    reason = str(error)
    return LocalizedValidationError(
        "recordFieldValidation", reason, reason, field=field
    )


def fail_rule(rule: LiteralString, *, field: str | None = None) -> NoReturn:
    """Supply only a declared field key, never a rejected input or parameter."""
    raise ValidationRuleError(rule, field=field)


class TaskParentCompletedError(ValueValidationError):
    def __init__(self) -> None:
        super().__init__("Reopen the parent before adding an incomplete subtask")


class TaskHierarchyCycleError(ValueValidationError):
    def __init__(self) -> None:
        super().__init__("Task parent relationships cannot contain a cycle")


class IncompleteSubtasksError(ValueValidationError):
    def __init__(self) -> None:
        super().__init__("Complete the subtasks before completing the parent task")


def definition_error(message: str) -> DefinitionError:
    """Build a source-definition error while keeping call sites declarative."""
    return DefinitionError(message)


def value_error(message: str) -> ValueValidationError:
    """Build a value-validation error while keeping call sites declarative."""
    return ValueValidationError(message)


def not_found_error(message: str) -> RecordNotFoundError:
    """Build a record-not-found error."""
    return RecordNotFoundError(message)


def conflict_error(message: str) -> VersionConflictError:
    """Build an optimistic-lock conflict error."""
    return VersionConflictError(message)


def fail_definition(message: str) -> NoReturn:
    """Raise a source-definition error from a validation branch."""
    raise definition_error(message)


def fail_value(message: str) -> NoReturn:
    """Raise a value-validation error from a validation branch."""
    raise value_error(message)


def fail_not_found(message: str) -> NoReturn:
    """Raise a record-not-found error from a query branch."""
    raise not_found_error(message)


def fail_conflict(message: str) -> NoReturn:
    """Raise a conflict error from a mutation branch."""
    raise conflict_error(message)


def fail_model_conflict() -> NoReturn:
    """Require a metadata refresh rather than an ordinary record retry."""
    raise ModelVersionConflictError
