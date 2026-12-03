"""Bounded, UI-independent contracts for durable human interaction."""

from datetime import datetime
from typing import Literal, Self, cast
from uuid import UUID

from pydantic import (
    Field,
    JsonValue,
    SerializationInfo,
    SerializerFunctionWrapHandler,
    StrictBool,
    model_serializer,
    model_validator,
)

from mp_crm.core.workflows.definition import WorkflowModel
from mp_crm.fields.configuration import normalize_config
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import fail_localized_value, fail_value
from mp_crm.records.models import FieldDefinition
from mp_crm.relations.replacements import INLINE_RELATION_LIMIT

MAX_OPTION = 200
MAX_TEXT = 10000
MAX_COMMENT = 4000


class HumanField(WorkflowModel):
    key: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
    label: str = Field(min_length=1, max_length=120)
    label_key: str | None = Field(default=None, alias="labelKey", max_length=100)
    label_object: str | None = Field(default=None, alias="labelObject", max_length=63)
    kind: Literal[
        "text",
        "number",
        "choice",
        "short_text",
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
        "url",
        "email",
        "phone",
        "multi_email",
        "multi_phone",
        "enum",
        "multi_enum",
        "string_array",
        "multi_url",
        "relation",
        "relation_many",
        "collection",
    ] = "text"
    required: bool = True
    options: tuple[str, ...] = Field(default=(), max_length=100)
    option_label_keys: dict[str, str] | None = Field(
        default=None, alias="optionLabelKeys", max_length=100
    )

    columns: tuple["HumanField", ...] = Field(default=(), max_length=4)

    config: dict[str, JsonValue] = Field(default_factory=dict)
    allowed_objects: tuple[str, ...] = Field(
        default=(), alias="allowedObjects", max_length=30
    )

    @model_serializer(mode="wrap")
    def _serialize(
        self, handler: SerializerFunctionWrapHandler, info: SerializationInfo
    ) -> dict[str, object]:
        value = cast("dict[str, object]", handler(self))
        if self.label_key is None:
            value.pop("labelKey" if info.by_alias else "label_key", None)
        if self.option_label_keys is None:
            value.pop("optionLabelKeys" if info.by_alias else "option_label_keys", None)
        return value

    @property
    def relation(self) -> bool:
        return self.kind in {"relation", "relation_many"}

    def references(self, value: JsonValue) -> tuple[tuple[str, UUID], ...]:
        if value is None:
            return ()
        values = (
            value
            if self.kind == "relation_many" and isinstance(value, list)
            else [value]
        )
        if self.kind == "relation_many" and not isinstance(value, list):
            fail_localized_value(
                "apiValidationList", "Multiple relation requires a list"
            )
        if len(values) > INLINE_RELATION_LIMIT:
            fail_localized_value("apiValidationListLong", "Too many selected records")
        result: list[tuple[str, UUID]] = []
        for item in values:
            if len(self.allowed_objects) == 1 and isinstance(item, str):
                result.append((self.allowed_objects[0], record_uuid(item)))
            elif (
                len(self.allowed_objects) > 1
                and isinstance(item, dict)
                and set(item) == {"objectKey", "recordId"}
                and item.get("objectKey") in self.allowed_objects
                and isinstance(item.get("recordId"), str)
            ):
                result.append(
                    (str(item["objectKey"]), record_uuid(str(item["recordId"])))
                )
            else:
                fail_localized_value(
                    "apiValidationHumanRelation",
                    "Relation requires a record of an allowed object",
                )
        if len(set(result)) != len(result):
            fail_localized_value(
                "apiValidationHumanDistinct", "Duplicate related records"
            )
        return tuple(result)

    @model_validator(mode="after")
    def check_columns(self) -> Self:
        if self.kind == "collection":
            if not self.columns or len({column.key for column in self.columns}) != len(
                self.columns
            ):
                fail_value("Collections require one to four columns with unique keys")
            if any(column.kind == "collection" for column in self.columns):
                fail_value("Nested collections are not supported")
        elif self.columns:
            fail_value("Only collections accept columns")
        return self

    @model_validator(mode="after")
    def check_options(self) -> Self:
        if self.kind == "choice" and (
            not self.options or len(set(self.options)) != len(self.options)
        ):
            fail_value("Choice fields need unique options")
        if any(not option or len(option) > MAX_OPTION for option in self.options):
            fail_value("Invalid choice option")
        if self.kind != "choice" and self.options:
            fail_value("Only choice fields accept options")
        if self.option_label_keys is not None and (
            self.kind != "choice" or self.option_label_keys.keys() - set(self.options)
        ):
            fail_value("Option labels require corresponding choice values")
        if self.relation and (
            not self.allowed_objects
            or len(set(self.allowed_objects)) != len(self.allowed_objects)
        ):
            fail_value("Relation needs unique allowed objects")
        if not self.relation and self.allowed_objects:
            fail_value("Only relations accept allowed objects")
        if not self.relation and self.kind not in {
            "text",
            "number",
            "choice",
            "collection",
        }:
            normalize_config(self.kind, self.config)
        return self

    def validate_value(self, value: JsonValue) -> None:
        if value is None or (
            value == "" and self.kind in {"text", "short_text", "long_text", "choice"}
        ):
            if self.required:
                fail_localized_value(
                    "apiValidationHumanRequired",
                    f"Field {self.key} is required",
                    self.label,
                )
            return
        if self.relation:
            if self.required and value == []:
                fail_localized_value(
                    "apiValidationHumanRequired",
                    f"Field {self.key} is required",
                    self.label,
                )
            self.references(value)
            return
        if self.kind not in {"text", "number", "choice"}:
            decode(
                FieldDefinition(
                    id=UUID(int=0),
                    key=self.key,
                    type=self.kind,
                    required=self.required,
                    has_default=False,
                    default=None,
                    config=dict(self.config),
                ),
                value,
            )
            return
        valid = False
        if self.kind == "text":
            valid = isinstance(value, str) and len(value) <= MAX_TEXT
        elif self.kind == "number":
            valid = type(value) in {int, float}
        elif self.kind == "choice":
            valid = isinstance(value, str) and value in self.options
        if not valid:
            fail_localized_value(
                "apiValidationHumanInvalid",
                f"Invalid value for field {self.key}",
                self.label,
            )

    def selected_references(self, value: JsonValue) -> tuple[tuple[str, UUID], ...]:
        if self.relation:
            return self.references(value)
        if self.kind == "collection" and isinstance(value, list):
            return tuple(
                ref
                for row in value
                if isinstance(row, dict)
                for col in self.columns
                for ref in col.selected_references(row.get(col.key))
            )
        return ()

    def normalized_value(self, value: JsonValue) -> JsonValue:
        if self.kind == "collection" and value is not None:
            if not isinstance(value, list) or (self.required and not value):
                fail_localized_value(
                    "apiValidationHumanRows",
                    f"Field {self.key} requires rows",
                    self.label,
                )
            keys = {column.key for column in self.columns}
            rows: list[JsonValue] = []
            for row in value:
                if not isinstance(row, dict) or set(row) - keys:
                    fail_localized_value(
                        "apiValidationHumanColumns",
                        f"Invalid columns for field {self.key}",
                        self.label,
                    )
                rows.append(
                    {
                        col.key: col.normalized_value(row.get(col.key))
                        for col in self.columns
                    }
                )
            return rows
        self.validate_value(value)
        if self.kind not in {"email", "phone", "multi_email", "multi_phone"}:
            return value
        return cast(
            "JsonValue",
            encode(
                decode(
                    FieldDefinition(
                        id=UUID(int=0),
                        key=self.key,
                        type=self.kind,
                        required=self.required,
                        has_default=False,
                        default=None,
                        config=dict(self.config),
                    ),
                    value,
                )
            ),
        )


class ApprovalChoice(WorkflowModel):
    approved: StrictBool
    label: str = Field(default="", max_length=120)


class HumanSpec(WorkflowModel):
    delivery: Literal["task", "inline"] = "task"
    title: str = Field(min_length=1, max_length=200)
    title_key: str | None = Field(default=None, alias="titleKey", max_length=100)
    description: str = Field(default="", max_length=4000)
    assignee_id: UUID | None = Field(default=None, alias="assigneeId")
    fields: tuple[HumanField, ...] = Field(default=(), max_length=40)
    approval_choices: tuple[ApprovalChoice, ...] = Field(
        default=(), alias="approvalChoices", max_length=2
    )

    @model_serializer(mode="wrap")
    def _serialize(
        self, handler: SerializerFunctionWrapHandler, info: SerializationInfo
    ) -> dict[str, object]:
        value = cast("dict[str, object]", handler(self))
        if self.title_key is None:
            value.pop("titleKey" if info.by_alias else "title_key", None)
        return value

    @model_validator(mode="after")
    def unique_fields(self) -> Self:
        if len({field.key for field in self.fields}) != len(self.fields):
            fail_value("Human form field keys must be unique")
        if any(field.key in {"approved", "comment"} for field in self.fields):
            fail_value("Reserved human field key")
        if len({choice.approved for choice in self.approval_choices}) != len(
            self.approval_choices
        ):
            fail_value("Approval decisions must be unique")
        return self

    @classmethod
    def for_step(cls, kind: str, config: dict[str, JsonValue]) -> Self:
        spec = cls.model_validate(config)
        if kind == "approval" and spec.delivery != "task":
            fail_value("Approvals require task delivery")
        return spec

    def reply(self, kind: str, values: dict[str, JsonValue]) -> dict[str, JsonValue]:
        if kind == "approval":
            approved = values.get("approved")
            if set(values) - {
                "approved",
                "comment",
                *(field.key for field in self.fields),
            } or not isinstance(approved, bool):
                fail_localized_value(
                    "apiValidationHumanDecision", "Approval requires a boolean decision"
                )
            if self.approval_choices and not any(
                choice.approved == approved for choice in self.approval_choices
            ):
                fail_localized_value(
                    "apiValidationHumanDecisionUnavailable",
                    "This approval decision is not allowed by the workflow",
                )
            comment = values.get("comment", "")
            if not isinstance(comment, str) or len(comment) > MAX_COMMENT:
                fail_localized_value(
                    "apiValidationHumanComment", "Invalid approval comment"
                )
            return {
                **{
                    field.key: field.normalized_value(values.get(field.key))
                    for field in self.fields
                },
                "approved": approved,
                "comment": comment,
            }
        if set(values) - {field.key for field in self.fields}:
            fail_localized_value("apiValidationUnexpectedField", "Unknown form field")
        return {
            field.key: field.normalized_value(values.get(field.key))
            for field in self.fields
        }


class HumanTask(WorkflowModel):
    id: UUID
    run_id: UUID
    run_revision: int
    assignee_id: UUID
    kind: Literal["approval", "form"]
    spec: HumanSpec
    status: Literal["pending", "completed", "cancelled"]
    response: dict[str, JsonValue] | None = None
    created_at: datetime
    completed_at: datetime | None = None

    def public(self) -> dict[str, object]:
        return {
            "id": str(self.id),
            "runId": str(self.run_id),
            "runRevision": self.run_revision,
            "assigneeId": str(self.assignee_id),
            "kind": self.kind,
            "spec": self.spec.model_dump(mode="json", by_alias=True),
            "status": self.status,
            "response": self.response,
            "createdAt": self.created_at.isoformat(),
            "completedAt": self.completed_at.isoformat() if self.completed_at else None,
        }


def record_uuid(value: str) -> UUID:
    try:
        return UUID(value)
    except ValueError:
        return fail_localized_value(
            "apiValidationHumanRelation", "Relation requires a valid record"
        )
