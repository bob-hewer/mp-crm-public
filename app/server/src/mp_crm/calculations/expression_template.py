"""Authored tags for a stored text expression."""

from dataclasses import dataclass
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    StringConstraints,
    ValidationError,
    model_validator,
)

from mp_crm.calculations.excel import expression_tag_ids
from mp_crm.fields.catalogue import SHORT_TEXT_LIMIT
from mp_crm.fields.generated import MAX_DIGITS, MAX_SAFE_START
from mp_crm.records.errors import fail_definition

FIELD_TYPE = "expression"
LookupMode = Literal["copy_once", "copy_on_relation_change", "sync"]
TagKind = Literal["text", "number", "date", "field", "formula"]
DatePart = Literal["year", "month", "day", "time", "date", "datetime"]
DATE_FORMATS: dict[DatePart, str] = {
    "year": "%Y",
    "month": "%m",
    "day": "%d",
    "time": "%H:%M:%S",
    "date": "%d/%m/%Y",
    "datetime": "%d/%m/%Y %H:%M:%S",
}


class TagSource(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    id: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
    kind: TagKind
    text: str = Field(default="", max_length=500, pattern=r"^[^\x00]*$")
    digits: StrictInt = Field(default=6, ge=1, le=MAX_DIGITS)
    date: DatePart = "date"
    path: str = Field(default="", max_length=256)
    mode: LookupMode = "copy_once"
    expression: str = Field(default="", max_length=4096)

    @model_validator(mode="after")
    def check_content(self) -> TagSource:
        if (self.kind == "field" and not self.path.strip()) or (
            self.kind == "formula" and not self.expression.strip()
        ):
            msg = "An expression tag requires a field path or formula"
            raise ValueError(msg)
        return self


class TemplateSource(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    tags: tuple[TagSource, ...] = Field(
        default=(TagSource(id="number", kind="number"),), max_length=48
    )
    source: str | None = Field(
        default=None, min_length=1, max_length=4096, pattern=r"^[^\x00]*$"
    )
    archive_previous: str | None = Field(
        default=None, alias="archivePrevious", pattern=r"^[a-z][A-Za-z0-9]{0,62}$"
    )
    start: StrictInt = Field(default=1, ge=0, le=MAX_SAFE_START)
    timeZone: str = Field(default="UTC", max_length=64)  # noqa: N815 - source document key

    @model_validator(mode="after")
    def check_tags(self) -> TemplateSource:
        if len({tag.id for tag in self.tags}) != len(self.tags):
            msg = "Expression tag IDs must be unique"
            raise ValueError(msg)
        if self.source is None and not self.tags:
            msg = "Expression requires at least one tag"
            raise ValueError(msg)
        if self.source is not None and not self.source.strip():
            msg = "Expression source must not be blank"
            raise ValueError(msg)
        minimum = sum(len(tag.text) for tag in self.tags if tag.kind == "text") + sum(
            tag.digits for tag in self.tags if tag.kind == "number"
        )
        if self.source is None and minimum > SHORT_TEXT_LIMIT:
            msg = "Expression literals and number widths exceed 500 characters"
            raise ValueError(msg)
        try:
            ZoneInfo(self.timeZone)
        except (ValueError, ZoneInfoNotFoundError) as error:
            msg = "Unknown expression time zone"
            raise ValueError(msg) from error
        return self


@dataclass(frozen=True, slots=True)
class ExpressionTag:
    id: str
    kind: TagKind
    text: str
    digits: int
    date: DatePart
    path: str
    mode: LookupMode
    expression: str


@dataclass(frozen=True, slots=True)
class ExpressionTemplate:
    tags: tuple[ExpressionTag, ...]
    start: int
    time_zone: str
    source: str | None = None

    @property
    def has_number(self) -> bool:
        return any(tag.kind == "number" for tag in self.tags)


def expression_template(config: dict[str, object]) -> ExpressionTemplate:
    try:
        source = TemplateSource.model_validate(config)
    except ValidationError as error:
        fail_definition(error.errors(include_input=False)[0]["msg"])
    used = expression_tag_ids(source.source) if source.source is not None else None
    if used is not None and not used <= {tag.id for tag in source.tags}:
        fail_definition("Expression contains an unknown tag")
    return ExpressionTemplate(
        tuple(
            ExpressionTag(
                tag.id,
                tag.kind,
                tag.text,
                tag.digits,
                tag.date,
                tag.path,
                tag.mode,
                tag.expression,
            )
            for tag in source.tags
            if used is None or tag.id in used
        ),
        source.start,
        source.timeZone,
        source.source,
    )
