"""Named filters and per-user favorites in presentation storage."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import UUID  # noqa: TC003 - Pydantic model field

from pydantic import BaseModel, ConfigDict, Field, JsonValue
from sqlalchemy import and_, delete, or_, select, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.orm.presentation.tables import favorites, presets
from mp_crm.orm.unit_of_work import (
    SqlAlchemyUnitOfWork,  # noqa: TC001 - injected at runtime
)
from mp_crm.records.errors import fail_conflict

if TYPE_CHECKING:
    from sqlalchemy.engine import RowMapping


class PresetChange(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=120)
    filters: list[dict[str, JsonValue]] = Field(max_length=100)
    shared: bool = False
    incremental: bool = True
    expected_version: int = Field(alias="expectedVersion", ge=0)


class PresetCopy(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    recipient_id: UUID | None = Field(default=None, alias="recipientId")


class PresetFavorite(BaseModel):
    model_config = ConfigDict(extra="forbid")
    favorite: bool


@dataclass(frozen=True)
class Preset:
    id: UUID
    owner: UUID
    name: str
    filters: list[dict[str, JsonValue]]
    shared: bool
    incremental: bool
    version: int
    favorite: bool

    def wire(self, actor: UUID, *, manage: bool) -> dict[str, object]:
        return {
            "id": str(self.id),
            "name": self.name,
            "filters": self.filters,
            "shared": self.shared,
            "incremental": self.incremental,
            "version": self.version,
            "favorite": self.favorite,
            "editable": manage if self.shared else actor == self.owner,
        }

    @classmethod
    def from_row(cls, row: RowMapping) -> Preset:
        return cls(
            row["id"],
            row["owner_id"],
            row["name"],
            json.loads(row["conditions"]),
            row["shared"],
            row["incremental"],
            row["version"],
            row["favorite"] is not None,
        )


class FilterPresetRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self.uow = uow

    async def rows(
        self,
        actor: UUID,
        object_id: UUID,
        preset_id: UUID | None = None,
        *,
        lock: bool = False,
    ) -> list[Preset]:
        query = (
            select(presets, favorites.c.user_id.label("favorite"))
            .select_from(
                presets.outerjoin(
                    favorites,
                    and_(
                        favorites.c.preset_id == presets.c.id,
                        favorites.c.user_id == actor,
                    ),
                )
            )
            .where(
                presets.c.object_id == object_id,
                or_(presets.c.shared, presets.c.owner_id == actor),
            )
        )
        if preset_id is not None:
            query = query.where(presets.c.id == preset_id)
        if lock:
            query = query.with_for_update(of=presets)
        rows = await self.uow.session.execute(
            query.order_by(presets.c.name, presets.c.id)
        )
        return [Preset.from_row(row) for row in rows.mappings()]

    async def save(
        self, owner: UUID, object_id: UUID, preset_id: UUID, change: PresetChange
    ) -> None:
        values = {
            "name": change.name,
            "conditions": json.dumps(change.filters, ensure_ascii=False),
            "shared": change.shared,
            "incremental": change.incremental,
            "version": change.expected_version + 1,
        }
        if change.expected_version == 0:
            query = (
                insert(presets)
                .values(id=preset_id, owner_id=owner, object_id=object_id, **values)
                .on_conflict_do_nothing()
                .returning(presets.c.id)
            )
            result = await self.uow.session.execute(query)
        else:
            result = await self.uow.session.execute(
                update(presets)
                .where(
                    presets.c.id == preset_id,
                    presets.c.object_id == object_id,
                    presets.c.version == change.expected_version,
                )
                .values(**values)
                .returning(presets.c.id)
            )
        if result.scalar_one_or_none() is None:
            fail_conflict("Filter preset changed")

    async def remove(self, preset_id: UUID, version: int) -> None:
        result = await self.uow.session.execute(
            delete(presets)
            .where(presets.c.id == preset_id, presets.c.version == version)
            .returning(presets.c.id)
        )
        if result.scalar_one_or_none() is None:
            fail_conflict("Filter preset changed")

    async def favorite(self, actor: UUID, preset_id: UUID, *, enabled: bool) -> None:
        if enabled:
            await self.uow.session.execute(
                insert(favorites)
                .values(preset_id=preset_id, user_id=actor)
                .on_conflict_do_nothing()
            )
        else:
            await self.uow.session.execute(
                delete(favorites).where(
                    favorites.c.preset_id == preset_id, favorites.c.user_id == actor
                )
            )
