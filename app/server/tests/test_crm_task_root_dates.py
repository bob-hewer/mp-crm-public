"""Date-only CRM schedules keep calendar-day boundaries through the Task adapter."""

import asyncio
from dataclasses import replace
from datetime import UTC, date, datetime
from typing import Literal
from unittest.mock import AsyncMock, Mock
from uuid import UUID

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.crm_task_roots import CrmTaskRoots
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.pipelines.metadata import default_pipeline
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.pipelines.store import PipelineStore
from mp_crm.records.codec import decode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from mp_crm.relations.writer import RelationWriter

CREATED = datetime(2026, 11, 26, 9, 15, tzinfo=UTC)
COMPLETED = datetime(2026, 11, 28, 17, 30, tzinfo=UTC)
DEADLINE = datetime(2030, 12, 1, 18, tzinfo=UTC)


def source_definition(kind: Literal["date", "datetime"] = "date") -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "Project",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "starts": {"type": kind},
                "ends": {"type": kind},
                "deadline": {"type": "datetime"},
            },
            "ui": {
                "tasksEnabled": True,
                "taskDeadlineField": "deadline",
                "schedule": {
                    "mapping": {
                        "enabled": True,
                        "startField": "starts",
                        "endField": "ends",
                    },
                    "managed": False,
                    "archived": False,
                    "standalone": True,
                },
            },
        }
    )


class RootScheduleCase:
    """Replace persistence/edge I/O, keeping the real root lifecycle and codecs."""

    def __init__(
        self,
        monkeypatch: pytest.MonkeyPatch,
        start: date | None,
        end: date | None,
        *,
        completed: bool = False,
        kind: Literal["date", "datetime"] = "date",
    ) -> None:
        self.definition = source_definition(kind)
        pipeline = default_pipeline(self.definition, "status")
        config = PipelineConfiguration(pipelines=(pipeline,))
        self.source = RecordResult(
            "Project",
            UUID(int=1),
            1,
            CREATED,
            CREATED,
            None,
            {
                "name": "Project",
                "pipeline": str(pipeline.id),
                "status": "completed" if completed else pipeline.start.key,
                "starts": start,
                "ends": end,
                "deadline": DEADLINE,
            },
        )
        self.task = RecordResult("Task", UUID(int=2), 1, CREATED, CREATED, None, {})
        task_definition = parse_definition(
            {
                "formatVersion": 2,
                "key": "Task",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text"},
                    "startAt": {"type": "datetime"},
                    "scheduledEndAt": {"type": "datetime"},
                    "dueAt": {"type": "datetime"},
                    "allDay": {"type": "boolean"},
                    "completed": {"type": "boolean"},
                },
            }
        )

        async def create(
            _object_key: str, values: dict[str, object], **_options: object
        ) -> RecordResult:
            self.task = replace(
                self.task,
                values={
                    "allDay": False,
                    **{
                        key: decode(task_definition.field(key), value)
                        for key, value in values.items()
                    },
                },
            )
            return self.task

        async def update(
            _object_key: str,
            _id: UUID,
            _version: int,
            values: dict[str, object],
            **_options: object,
        ) -> RecordResult:
            self.source = replace(
                self.source,
                version=self.source.version + 1,
                values=self.source.values
                | {
                    key: decode(self.definition.field(key), value)
                    for key, value in values.items()
                },
            )
            return self.source

        async def record(
            reference: RecordReference, **_options: object
        ) -> RecordResult:
            return self.task if reference.object_key == "Task" else self.source

        async def edge(
            task: RecordResult,
            _key: str,
            _target: RecordReference,
            _actor: UUID | None,
        ) -> RecordResult:
            return task

        self.writer = Mock(
            spec=RecordWriter,
            create=AsyncMock(side_effect=create),
            update=AsyncMock(side_effect=update),
        )
        store = Mock(
            spec=CrmTaskRootRepository,
            task_id=AsyncMock(return_value=None),
            completed_at=AsyncMock(return_value=COMPLETED),
            bind=AsyncMock(),
            direct_children=AsyncMock(return_value=()),
            source=AsyncMock(return_value=RecordReference("Project", self.source.id)),
            registry=Mock(get=AsyncMock(return_value=self.definition)),
            uow=Mock(session=Mock()),
        )
        self.roots = CrmTaskRoots(
            store,
            Mock(spec=PipelineStore, get=AsyncMock(return_value=(None, config))),
            Mock(spec=RelationRepository, record=AsyncMock(side_effect=record)),
            Mock(spec=RelationWriter),
            Mock(spec=RecordAuthorization),
            Mock(spec=RecordScope),
        )
        monkeypatch.setattr(self.roots, "_edge", edge)

    def ensure(self, *, initialize: bool = False) -> RecordResult:
        result = asyncio.run(
            self.roots.ensure(
                self.writer, self.definition, self.source, None, initialize=initialize
            )
        )
        assert result is not None
        return result

    def mirror(self, values: dict[str, ScalarValue]) -> RecordResult:
        async def run() -> RecordResult:
            self.task = replace(self.task, values={"isCrmRoot": True, **values})
            await self.roots.from_task(self.writer, self.task, None, None)
            return self.source

        return asyncio.run(run())


@pytest.mark.parametrize(
    ("start", "end", "exclusive_end"),
    [
        (date(2026, 11, 28), date(2026, 11, 28), datetime(2026, 11, 29, tzinfo=UTC)),
        (date(2028, 2, 28), date(2028, 2, 29), datetime(2028, 3, 1, tzinfo=UTC)),
        (date(2026, 11, 27), date(2026, 12, 1), datetime(2026, 12, 2, tzinfo=UTC)),
    ],
)
def test_date_schedule_roundtrip_uses_exclusive_task_end(
    monkeypatch: pytest.MonkeyPatch, start: date, end: date, exclusive_end: datetime
) -> None:
    case = RootScheduleCase(monkeypatch, start, end)
    task = case.ensure()
    assert task.values["allDay"] is True
    assert task.values["startAt"] == datetime.fromisoformat(f"{start}T00:00:00+00:00")
    assert task.values["scheduledEndAt"] == exclusive_end
    assert task.values["dueAt"] == DEADLINE
    assert case.source.values["starts"] == start
    assert case.source.values["ends"] == end


def test_null_date_boundaries_remain_unplanned(monkeypatch: pytest.MonkeyPatch) -> None:
    case = RootScheduleCase(monkeypatch, None, None)
    task = case.ensure()
    assert task.values["startAt"] is task.values["scheduledEndAt"] is None
    assert task.values["allDay"] is True
    assert task.values["dueAt"] == DEADLINE
    assert case.source.values["starts"] is case.source.values["ends"] is None


@pytest.mark.parametrize("kind", ["date", "datetime"])
def test_completed_root_backfill_uses_source_temporal_precision(
    monkeypatch: pytest.MonkeyPatch, kind: Literal["date", "datetime"]
) -> None:
    case = RootScheduleCase(monkeypatch, None, None, completed=True, kind=kind)
    task = case.ensure(initialize=True)
    assert task.values["completed"] is True
    assert task.values["dueAt"] == DEADLINE
    if kind == "date":
        assert task.values["allDay"] is True
        assert task.values["startAt"] == datetime(2026, 11, 26, tzinfo=UTC)
        assert task.values["scheduledEndAt"] == datetime(2026, 11, 29, tzinfo=UTC)
        assert case.source.values["starts"] == date(2026, 11, 26)
        assert case.source.values["ends"] == date(2026, 11, 28)
    else:
        assert task.values["startAt"] == CREATED
        assert task.values["scheduledEndAt"] == COMPLETED
        assert case.source.values["starts"] == CREATED
        assert case.source.values["ends"] == COMPLETED


def test_timed_task_boundary_still_cannot_be_mirrored_into_a_date_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = RootScheduleCase(monkeypatch, date(2026, 11, 28), date(2026, 11, 28))
    with pytest.raises(ValueValidationError, match="date-only CRM field"):
        case.mirror(
            {"startAt": CREATED, "scheduledEndAt": COMPLETED, "dueAt": DEADLINE}
        )


def test_date_root_cannot_be_changed_to_a_timed_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = RootScheduleCase(monkeypatch, date(2026, 11, 28), date(2026, 11, 28))
    with pytest.raises(ValueValidationError, match="all-day"):
        case.mirror(
            {
                "startAt": datetime(2026, 11, 28, tzinfo=UTC),
                "scheduledEndAt": datetime(2026, 11, 29, tzinfo=UTC),
                "allDay": False,
                "dueAt": DEADLINE,
            }
        )
