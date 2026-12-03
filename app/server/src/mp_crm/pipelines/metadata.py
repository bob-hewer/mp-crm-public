"""One-way stage provider projection into current inline enum field metadata."""

import hashlib
import json
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from itertools import pairwise
from typing import TYPE_CHECKING, Literal, cast

from sqlalchemy import inspect, select
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.options.models import Catalog
from mp_crm.options.sources import catalog_payload
from mp_crm.orm.pipelines import configuration
from mp_crm.pipelines.models import (
    ColumnPosition,
    Pipeline,
    PipelineConfiguration,
    Position,
    Stage,
    Transition,
    stored_configuration,
)
from mp_crm.records.crm_task_root import with_root_schedule
from mp_crm.records.errors import fail_definition, fail_value
from mp_crm.records.field_settings import preserve_editable_field_settings
from mp_crm.records.models import ObjectDefinition

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy.engine import RowMapping


def default_pipeline(
    definition: ObjectDefinition,
    status_field: str,
    caption: Callable[[str], str] | None = None,
) -> Pipeline:
    existing = next(
        (field for field in definition.fields if field.key == status_field), None
    )
    if existing is not None and (
        existing.type != "enum" or existing.archived or existing.computed
    ):
        fail_value("Pipeline status must use an active editable enum field")
    options = (
        cast("list[dict[str, str]]", existing.config.get("options", []))
        if existing
        else []
    )
    return pipeline_from_options(options, caption)


def pipeline_from_options(
    options: list[dict[str, str]], caption: Callable[[str], str] | None = None
) -> Pipeline:
    def label(key: str) -> str:
        return caption(key) if caption is not None else ui_message("ru", key, {})

    def new_stage() -> Stage:
        return Stage(
            key="new", label=label("pipelinesStageNew"), color="#6699dd", role="start"
        )

    initial_key = next(
        (
            item["key"]
            for item in options
            if item["key"] not in {"completed", "cancelled"}
        ),
        "new",
    )
    stages = [
        Stage(
            key=item["key"],
            label=item["label"],
            color=item["color"],
            order=index,
            role="start" if item["key"] == initial_key else "normal",
        )
        for index, item in enumerate(options)
    ]
    if not stages:
        stages = [
            new_stage(),
            Stage(
                key="in_progress",
                label=label("pipelinesStageInProgress"),
                color="#f4bd32",
                order=1,
            ),
        ]
    for key, text, color, role in (
        ("completed", "pipelinesStageCompleted", "#22a06b", "success"),
        ("cancelled", "pipelinesStageCancelled", "#db5261", "failure"),
    ):
        match = next((stage for stage in stages if stage.key == key), None)
        if match is None:
            stages.append(
                Stage(
                    key=key,
                    label=label(text),
                    color=color,
                    order=len(stages),
                    role=cast("Literal['success', 'failure']", role),
                )
            )
        else:
            stages[stages.index(match)] = match.model_copy(update={"role": role})
    if not any(stage.role == "start" for stage in stages):
        stages.insert(0, new_stage())
    normal = [stage for stage in stages if stage.role in {"start", "normal"}]
    finals = [stage for stage in stages if stage.role in {"success", "failure"}]
    stages = [
        stage.model_copy(
            update={
                "position": Position(
                    x=index * 240, y=260 if stage.role == "failure" else 80
                )
            }
        )
        for index, stage in enumerate((*normal, *finals))
    ]
    transitions = [
        Transition(
            name=f"{source.label} → {target.label}",
            fromStageId=source.id,
            toStageId=target.id,
        )
        for source, target in pairwise(normal)
    ]
    transitions.extend(
        Transition(
            name=f"{source.label} → {target.label}",
            fromStageId=source.id,
            toStageId=target.id,
        )
        for source in normal
        for target in finals
    )
    return Pipeline(
        key="default",
        name=label("settingsStages"),
        isDefault=True,
        successLabel=label("pipelinesCompleteAction"),
        failureLabel=label("pipelinesCancelAction"),
        reopenLabel=label("pipelinesReopenAction"),
        stages=tuple(stages),
        transitions=tuple(transitions),
        protectedStageIds=tuple(stage.id for stage in stages if stage.role != "normal"),
    )


def inline_options(config: PipelineConfiguration) -> list[dict[str, str]]:
    options: dict[str, dict[str, str]] = {}
    for pipeline in config.pipelines:
        for stage in sorted(pipeline.stages, key=lambda item: item.order):
            option = {"key": stage.key, "label": stage.label, "color": stage.color}
            if stage.key in options and options[stage.key] != option:
                fail_value("Shared stage keys require equal label and color")
            options[stage.key] = option
    return list(options.values())


def policy_revision(config: PipelineConfiguration) -> str:
    document = config.model_dump(mode="json", by_alias=True)
    # Existing installations persist this digest in the status field definition.
    for pipeline in document["pipelines"]:
        for key in ("wipLimit", "wipLimitPerPerformer"):
            if pipeline[key] is None:
                del pipeline[key]
        for stage in pipeline["stages"]:
            for key in (
                "exitRequiredFields",
                "exitWorkflowIds",
                "countsTowardWip",
                "wipLimit",
                "wipLimitPerPerformer",
                "countsTowardBoardWip",
            ):
                if not stage[key]:
                    del stage[key]
    return hashlib.sha256(
        json.dumps(
            document,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()


def project_definition(
    definition: ObjectDefinition, config: PipelineConfiguration
) -> dict[str, object]:
    source = cast("dict[str, object]", json.loads(definition.snapshot))
    fields = cast("dict[str, dict[str, object]]", source["fields"])
    status = fields.setdefault(config.status_field, {"type": "enum"})
    previous_config = cast("dict[str, object]", status.get("config", {}))
    option_source = previous_config.get("optionSource")
    status_config: dict[str, object] = {
        "allowCustomOptions": False,
        "pipelineRole": "status",
        "pipelinePolicyRevision": policy_revision(config),
    }
    if is_string_object(option_source) and option_source.get("kind") == "catalog":
        status_config["optionSource"] = option_source
    else:
        status_config["options"] = inline_options(config)
    status.update(
        required=True,
        editability="editable",
        storage="column",
        defaultValue=config.default.start.key,
        config=status_config,
    )
    status.pop("formula", None)
    status.pop("source", None)
    rules = cast("dict[str, object]", status.get("rules", {}))
    if rules:
        status["rules"] = {
            key: value for key, value in rules.items() if key == "visible"
        }
    managed: dict[str, dict[str, object]] = {
        config.pipeline_field: {
            "type": "short_text",
            "required": True,
            "editability": "read_only_after_create",
            "defaultValue": str(config.default.id),
            "config": {"pipelineRole": "model"},
            "presentation": {"inlineEditable": False},
        },
        config.entered_at_field: {
            "type": "datetime",
            "required": True,
            "defaultValue": datetime.now(UTC).isoformat(),
            "editability": "read_only",
            "config": {"pipelineRole": "enteredAt"},
        },
        config.duration_field: {
            "type": "duration",
            "storage": "virtual",
            "formula": {
                "enabled": True,
                "expression": f"elapsedSeconds({config.entered_at_field})",
            },
            "config": {"pipelineRole": "duration"},
        },
    }
    for key, value in managed.items():
        if (
            key in fields
            and cast("dict[str, object]", fields[key].get("config", {})).get(
                "pipelineRole"
            )
            != cast("dict[str, object]", value["config"])["pipelineRole"]
        ):
            fail_value(f"Field '{key}' already exists and is not managed by pipelines")
        # Preserve the entry default on later publications; it is only a backfill seed.
        if key in fields and key == config.entered_at_field:
            value["defaultValue"] = fields[key].get("defaultValue")
        fields[key] = preserve_editable_field_settings(value, fields.get(key, {}))
    return with_root_schedule(source) if config.enabled else source


def include_kanban_column(
    source: dict[str, object],
    config: PipelineConfiguration,
    key: str,
    position: ColumnPosition | None = None,
) -> None:
    ui = source.get("ui")
    views = ui.get("recordViews") if is_string_object(ui) else None
    board = views.get("kanban") if is_string_object(views) else None
    if (
        not is_string_object(board)
        or board.get("enabled") is not True
        or board.get("statusField") != config.status_field
        or not any(
            stage.key == key for model in config.pipelines for stage in model.stages
        )
    ):
        fail_value("Column must belong to the active kanban status field")
    columns = board.get("columnOptions")
    if position is not None:
        existing = (
            cast("list[str]", columns)
            if isinstance(columns, list)
            else [item["key"] for item in inline_options(config)]
        )
        ordered = [item for item in existing if item != key]
        if position.anchor not in ordered:
            fail_value("The reference column is no longer on this board")
        index = ordered.index(position.anchor) + int(position.side == "right")
        ordered.insert(index, key)
        board["columnOptions"] = ordered
    elif isinstance(columns, list) and key not in columns:
        board["columnOptions"] = [*columns, key]


def project_configuration(
    current: ConfigurationBundle,
    definition: ObjectDefinition,
    config: PipelineConfiguration,
    *,
    option_catalogs: tuple[Catalog, ...] | None = None,
) -> ConfigurationBundle:
    document = current.payload()
    if option_catalogs is not None:
        document["catalogs"] = catalog_payload(option_catalogs)
    entities = cast("list[dict[str, object]]", document["entities"])
    document["entities"] = [
        json.loads(definition.snapshot) if item["key"] == definition.key else item
        for item in entities
    ]
    resources = cast("list[dict[str, object]]", document.setdefault("pipelines", []))
    document["pipelines"] = [
        item for item in resources if item["objectKey"] != definition.key
    ] + [
        {
            "objectKey": definition.key,
            "configuration": config.model_dump(mode="json", by_alias=True),
        }
    ]
    translations = cast("dict[str, dict[str, object]]", document["translations"])
    defaults = {
        "ru": ("Статус", "Пайплайн", "Дата входа на стадию", "Время на стадии"),
        "en": ("Status", "Pipeline", "Stage entry time", "Time in stage"),
    }
    fields = (
        config.status_field,
        config.pipeline_field,
        config.entered_at_field,
        config.duration_field,
    )
    for locale, labels in defaults.items():
        translated = translations.setdefault(locale, {"common": {}, "entities": {}})
        entity_labels = cast("dict[str, dict[str, object]]", translated["entities"])
        entity = entity_labels.setdefault(definition.key, {"fields": {}})
        names = cast("dict[str, str]", entity["fields"])
        for key, label in zip(fields, labels, strict=True):
            names.setdefault(key, label)
    return ConfigurationBundle.parse(document)


def compatible_managed_field(
    desired: dict[str, object], current: dict[str, object], *, status: bool
) -> dict[str, object]:
    # Existing installations round-trip unchanged until the owning Save adds proof.
    if (
        status
        and cast("dict[str, object]", current.get("config", {})).get(
            "pipelinePolicyRevision"
        )
        is None
    ):
        desired = dict(desired)
        config = dict(cast("dict[str, object]", desired.get("config", {})))
        config.pop("pipelinePolicyRevision", None)
        desired["config"] = config
    return desired


async def validate_managed_fields(
    connection: AsyncConnection,
    definitions: tuple[ObjectDefinition, ...],
    candidate_owners: Mapping[str, PipelineConfiguration] | None = None,
) -> None:
    installed = await connection.run_sync(
        lambda sync: inspect(sync).has_table(configuration.name)
    )
    rows: Sequence[RowMapping] = (
        (await connection.execute(select(configuration))).mappings().all()
        if installed
        else ()
    )
    configs = {
        str(row["object_key"]): stored_configuration(row["definition"]) for row in rows
    }
    if candidate_owners is not None:
        configs.update(candidate_owners)
    owners = {key for key, config in configs.items() if config.pipelines}
    if any(
        item.key not in owners
        and any(field.config.get("pipelineRole") is not None for field in item.fields)
        for item in definitions
    ):
        fail_definition(
            "Pipeline managed fields require an existing pipeline configuration"
        )
    objects = {item.key: item for item in definitions}
    for object_key, config in configs.items():
        if not config.pipelines:
            continue
        definition = objects.get(object_key)
        if definition is None:
            fail_definition("An object with pipelines cannot be removed")
        expected = project_definition(definition, config)
        actual = cast("dict[str, object]", json.loads(definition.snapshot))
        expected_fields = cast("dict[str, object]", expected["fields"])
        actual_fields = cast("dict[str, dict[str, object]]", actual["fields"])
        for key in (
            config.status_field,
            config.pipeline_field,
            config.entered_at_field,
            config.duration_field,
        ):
            if key not in actual_fields:
                fail_definition("Pipeline managed fields cannot be removed")
            desired = cast("dict[str, object]", expected_fields[key])
            current = actual_fields[key]
            desired = compatible_managed_field(
                desired, current, status=key == config.status_field
            )
            properties = (
                "type",
                "config",
                "required",
                "defaultValue",
                "editability",
                "storage",
                "formula",
                "source",
            )
            if key == config.status_field and current.get("rules", {}) != desired.get(
                "rules", {}
            ):
                fail_definition(
                    "Pipeline status cannot override required/editable rules"
                )
            if (
                any(current.get(name) != desired.get(name) for name in properties)
                or current.get("archived") is True
                or current.get("deleted") is True
            ):
                fail_definition(
                    "Edit pipeline managed fields through object Pipelines settings"
                )
