"""Authorized get/list/count; no HTTP, SQL or alternate record retrieval path."""

from dataclasses import replace
from datetime import UTC, datetime
from itertools import batched
from uuid import UUID

from mp_crm.core.access.administration import permits
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import RecordIdentityPage, RecordPage, RecordQuery
from mp_crm.core.access.record_authors import participant_labels
from mp_crm.core.access.relation_access import require_endpoint_read
from mp_crm.core.access.relation_hydration import (
    MAX_HYDRATED_ANCHORS,
    RelationHydration,
    bounded_preview_limit,
    hydration_endpoints,
    reference_presentation,
    reference_projection,
)
from mp_crm.core.access.relation_values import related_identities
from mp_crm.core.access.task_workspace import task_membership, task_tree_parent
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.records.errors import (
    ObjectNotFoundError,
    fail_conflict,
    fail_not_found,
    fail_value,
)
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.filters import parse_filters
from mp_crm.records.models import RecordResult, RelationPreview, SubtaskCounts
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import (
    RecordSelection,
    RelatedTo,
    RelatedToBatch,
    RelationCandidates,
)
from mp_crm.records.serialization import record_payload
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.models import RecordReference, RelationEndpoint


class AuthorizedRecordQueries:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        reader: RecordReader,
        calculations: CalculationVisibility,
        recorder: IChangeRecorder,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._reader = reader
        self._calculations = calculations
        self._recorder = recorder

    async def next_untitled_number(
        self, actor_id: UUID, object_key: str, record_id: UUID | None = None
    ) -> int:
        async def operation() -> int:
            decision = await self._authorization.resolve(
                actor_id, object_key, reference=True
            )
            action = "create" if record_id is None else "update"
            if decision.definition.persistence == "physical":
                decision.require(action)
                if record_id is not None:
                    if not decision.field_writable(
                        decision.definition.title_field, action
                    ):
                        raise AccessDeniedError
                    await self._reader.get(
                        object_key,
                        record_id,
                        selection=decision.selection("read", action),
                    )
            elif (
                not decision.administrator
                and not any(
                    permits(decision.policy, capability, action)
                    for capability in (
                        ("users", "apiKeys") if object_key == "User" else ("roles",)
                    )
                )
                and not (object_key == "User" and record_id == actor_id)
            ):
                raise AccessDeniedError
            decision.require("read")
            if not decision.field_readable(decision.definition.title_field):
                raise AccessDeniedError
            if record_id is not None and decision.definition.persistence != "physical":
                await self._reader.get(object_key, record_id)
            return await self._reader.next_untitled_number(object_key)

        return await self._uow.execute(operation, read=True)

    async def get(  # noqa: PLR0913 - bounded read decorations and explicit trash scope
        self,
        actor_id: UUID,
        object_key: str,
        record_id: UUID,
        *,
        observe: bool = False,
        hydration: RelationHydration | None = None,
        trash: bool = False,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("read")
            if trash and decision.definition.persistence != "physical":
                fail_value("Trash is only available for ordinary records")
            projected = await self._calculations.project(
                decision,
                await self._reader.get(
                    object_key,
                    record_id,
                    selection=replace(decision.selection("read"), trashed_only=trash),
                    projection=decision.read_projection(),
                ),
            )
            if observe:
                with actor_context(actor_id):
                    self._recorder.action(
                        "record.read",
                        object_key,
                        record_id,
                        {
                            "version": projected.version,
                            "after": record_payload(projected),
                        },
                    )
            row = replace(projected, model_revision=decision.model_revision)
            if hydration is not None:
                return (await self.hydrate(decision, (row,), hydration))[0]
            return row

        return await self._uow.execute(operation, read=True)

    async def get_many(
        self, actor_id: UUID, object_key: str, record_ids: tuple[UUID, ...]
    ) -> tuple[RecordResult, ...]:
        """Read a complete authorized selection in input order, without observations."""

        async def operation() -> tuple[RecordResult, ...]:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("read")
            found: dict[UUID, RecordResult] = {}
            for ids in batched(tuple(dict.fromkeys(record_ids)), 100, strict=False):
                rows = await self._reader.list(
                    object_key,
                    100,
                    0,
                    selection=replace(decision.selection("read"), record_ids=ids),
                    projection=decision.read_projection(),
                )
                for row in rows:
                    found[row.id] = replace(
                        await self._calculations.project(decision, row),
                        model_revision=decision.model_revision,
                    )
            if any(record_id not in found for record_id in record_ids):
                fail_not_found("Record was not found")
            return tuple(found[record_id] for record_id in record_ids)

        return await self._uow.execute(operation, read=True)

    async def page(  # noqa: PLR0913 - explicit query and optional read decoration
        self,
        actor_id: UUID,
        object_key: str,
        query: RecordQuery,
        *,
        related: RelatedTo | RelationCandidates | None = None,
        reference: bool = False,
        hydration: RelationHydration | None = None,
        fields: tuple[str, ...] | None = None,
        trash: bool = False,
        record_ids: tuple[UUID, ...] | None = None,
        minimal: bool = False,
    ) -> RecordPage:
        async def operation() -> RecordPage:
            decision = await self._authorization.resolve(
                actor_id, object_key, reference=reference
            )
            decision.require("read")
            if trash and decision.definition.persistence != "physical":
                fail_value("Trash is only available for ordinary records")
            plan = decision.query_plan(
                query.filters,
                sort_field=query.sort_field,
                sort_direction=query.sort_direction,
                search=query.search,
            )
            selection = replace(
                plan.selection,
                related=related if isinstance(related, RelatedTo) else None,
                candidates=related if isinstance(related, RelationCandidates) else None,
                trashed_only=trash,
                record_ids=record_ids,
                task_workspace=task_membership(decision, query.task_workspace),
                tree_parent=task_tree_parent(decision, query),
            )
            projection = decision.read_projection()
            if minimal:
                projection = RecordProjection(
                    decision.definition.id,
                    projection.field_ids & reference_projection(decision).field_ids,
                )
            if fields is not None:
                known = {field.key for field in readable_fields(decision.definition)}
                if any(
                    key not in known or not decision.field_readable(key)
                    for key in fields
                ):
                    raise AccessDeniedError
                projection = RecordProjection(
                    decision.definition.id,
                    frozenset(
                        field.id
                        for field in decision.definition.fields
                        if field.key in fields
                    ),
                )
            rows, total = await self._reader.page(
                replace(plan, selection=selection),
                query.limit,
                query.offset,
                projection,
            )
            items = tuple(
                [
                    await self._related_record(
                        decision, row, readable=True, minimal=True
                    )
                    if minimal
                    else replace(
                        await self._calculations.project(decision, row),
                        model_revision=decision.model_revision,
                    )
                    for row in rows
                ]
            )
            if not minimal and not trash and fields != ():
                items = await self._with_subtask_counts(decision, items)
            if hydration is not None:
                items = await self.hydrate(decision, items, hydration)
            return RecordPage(items, total, decision.policy.revision)

        return await self._uow.execute(operation, read=True)

    async def _with_subtask_counts(
        self, decision: RecordDecision, rows: tuple[RecordResult, ...]
    ) -> tuple[RecordResult, ...]:
        if not rows or decision.definition.key != "Task" or decision.graph is None:
            return rows
        fields = {
            field.key for field in decision.definition.fields if not field.archived
        }
        if not {"subtasks", "completed"} <= fields or not all(
            decision.field_readable(key) for key in ("subtasks", "completed")
        ):
            return rows
        relation = decision.graph.endpoint("Task", "subtasks")
        anchors = tuple(
            RecordReference("Task", row.id) for row in rows if row.reference_readable
        )
        if not anchors:
            return rows
        counts = await self._reader.subtask_counts(
            RelatedToBatch(relation, anchors, reverse=True), decision.selection("read")
        )
        return tuple(
            replace(row, subtask_counts=counts.get(row.id, SubtaskCounts()))
            if row.reference_readable
            else row
            for row in rows
        )

    async def scan(  # noqa: PLR0913 - trusted keyset and projected selection
        self,
        actor_id: UUID,
        object_key: str,
        fields: tuple[str, ...],
        *,
        limit: int = 100,
        after_id: UUID | None = None,
        filters: object | None = None,
    ) -> tuple[RecordResult, ...]:
        """Worker/export reads use the same row, field and calculation permissions."""

        async def operation() -> tuple[RecordResult, ...]:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("read")
            if any(not decision.field_readable(key) for key in fields):
                raise AccessDeniedError
            projection = RecordProjection(
                decision.definition.id,
                frozenset(
                    field.id
                    for field in decision.definition.fields
                    if field.key in fields
                ),
            )
            rows = await self._reader.scan(
                decision.query_plan(filters), limit, projection, after_id=after_id
            )
            return tuple(
                [
                    replace(
                        await self._calculations.project(decision, row),
                        model_revision=decision.model_revision,
                    )
                    for row in rows
                ]
            )

        return await self._uow.execute(operation, read=True)

    async def count(
        self, actor_id: UUID, object_key: str, filters: object | None = None
    ) -> int:
        async def operation() -> int:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("read")
            return await self._reader.query_count(decision.query_plan(filters))

        return await self._uow.execute(operation, read=True)

    async def selection_snapshot(
        self,
        actor_id: UUID,
        object_key: str,
        query: RecordQuery,
        *,
        ordered: bool = False,
    ) -> tuple[tuple[UUID, int], ...]:
        async def operation() -> tuple[tuple[UUID, int], ...]:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("read")
            plan = decision.query_plan(
                query.filters,
                search=query.search,
                sort_field=query.sort_field if ordered else None,
                sort_direction=query.sort_direction if ordered else "asc",
            )
            selection = replace(
                plan.selection,
                task_workspace=task_membership(decision, query.task_workspace),
                tree_parent=task_tree_parent(decision, query),
            )
            return await self._reader.selection_snapshot(
                replace(plan, selection=selection)
            )

        return await self._uow.execute(operation, read=True)

    async def selection_page(
        self, actor_id: UUID, object_key: str, query: RecordQuery
    ) -> RecordIdentityPage:
        """Bounded bulk-selection adapter; membership is always reauthorized."""
        page = await self.page(actor_id, object_key, query, fields=())
        return RecordIdentityPage(
            tuple(row.id for row in page.items), page.total, page.policy_revision
        )

    async def export_page(
        self,
        actor_id: UUID,
        object_key: str,
        query: RecordQuery,
        fields: tuple[str, ...],
    ) -> RecordPage:
        """Bounded export adapter using the ordinary query and field permissions."""
        return await self.page(actor_id, object_key, query, fields=fields)

    async def labels(  # noqa: PLR0913 - explicit paging/search query contract
        self,
        actor_id: UUID,
        object_key: str,
        *,
        record_ids: tuple[UUID, ...] | None = None,
        search: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, object]:
        """Project bounded picker labels without exposing other record fields."""

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(
                actor_id, object_key, reference=True
            )
            decision.require("read")
            title = decision.definition.field(decision.definition.title_field)
            readable = decision.field_readable(title.key)
            plan = decision.query_plan(search=search)
            selection = replace(
                plan.selection,
                record_ids=(
                    None if record_ids is None else tuple(dict.fromkeys(record_ids))
                ),
            )
            search_fields = (title.key,) if readable else ()
            filters: list[object] | None = (
                [{"field": "accountType", "op": "eq", "value": "human"}]
                if object_key == "User" and record_ids is None
                else None
            )
            rows, total = await self._reader.page(
                replace(
                    plan,
                    selection=selection,
                    filters=parse_filters(filters, decision.definition),
                    search_fields=search_fields,
                ),
                limit,
                offset,
                RecordProjection(
                    decision.definition.id,
                    frozenset({title.id}) if readable else frozenset(),
                ),
            )
            return {
                "items": [
                    {
                        "id": str(row.id),
                        "label": str(row.values.get(title.key) or row.id)
                        if readable
                        else str(row.id),
                    }
                    for row in rows
                ],
                "total": total,
                "limit": limit,
                "offset": offset,
                "modelRevision": decision.model_revision,
                "policyRevision": decision.policy.revision,
            }

        return await self._uow.execute(operation, read=True)

    async def labels_by_ids(
        self,
        actor_id: UUID,
        object_key: str,
        record_ids: tuple[UUID, ...],
        *,
        optional: bool = False,
    ) -> list[dict[str, object]]:
        """Resolve an explicit set completely, with bounded reads and no COUNT."""

        async def operation() -> list[dict[str, object]]:
            try:
                decision = await self._authorization.resolve(
                    actor_id, object_key, reference=True
                )
                decision.require("read")
            except (AccessDeniedError, ObjectNotFoundError):
                if optional:
                    return []
                raise
            title = decision.definition.field(decision.definition.title_field)
            readable = decision.field_readable(title.key)
            projection = RecordProjection(
                decision.definition.id,
                frozenset({title.id}) if readable else frozenset(),
            )
            items: list[dict[str, object]] = []
            for ids in batched(tuple(dict.fromkeys(record_ids)), 100, strict=False):
                rows = await self._reader.list(
                    object_key,
                    100,
                    0,
                    selection=replace(decision.selection("read"), record_ids=ids),
                    projection=projection,
                )
                items.extend(
                    {
                        "id": str(row.id),
                        "label": str(row.values.get(title.key) or row.id)
                        if readable
                        else str(row.id),
                    }
                    for row in rows
                )
            return items

        return await self._uow.execute(operation, read=True)

    async def author_labels(
        self, actor_id: UUID, object_key: str, record_id: UUID
    ) -> dict[str, object]:
        """Only authors of this readable record may receive a restricted label."""

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(
                actor_id, object_key, reference=True
            )
            decision.require("read")
            record = await self._reader.get(
                object_key,
                record_id,
                selection=decision.selection("read"),
                projection=RecordProjection(decision.definition.id, frozenset()),
            )
            authors = {
                key: identity
                for key, identity in (
                    ("createdBy", record.created_by),
                    ("updatedBy", record.updated_by),
                )
                if decision.field_readable(key)
            }
            ids = tuple(
                dict.fromkeys(item for item in authors.values() if item is not None)
            )
            labels = await self.participant_labels(decision, ids)
            return {
                key: None if identity is None else labels.get(identity)
                for key, identity in authors.items()
            }

        return await self._uow.execute(operation, read=True)

    async def participant_labels(
        self, source: RecordDecision, identities: tuple[UUID, ...]
    ) -> dict[UUID, dict[str, object]]:
        """Internal callers prove identities from readable author/history facts."""
        return await participant_labels(
            self._authorization, self._reader, source, identities
        )

    async def related_identities(
        self, source: RecordDecision, object_key: str, related: RelatedTo
    ) -> tuple[UUID, ...]:
        """Readable relation membership is independent of target label/row access."""
        return await related_identities(self._reader, source, object_key, related)

    async def related_labels(  # noqa: PLR0913 - explicit authorized relation projection
        self,
        source: RecordDecision,
        object_key: str,
        query: RecordQuery,
        related: RelatedTo,
        *,
        record_ids: tuple[UUID, ...] | None = None,
        selected: bool = False,
    ) -> RecordPage:
        """Expose relation labels while keeping target record contents protected."""
        if source.graph is None or not source.can_reference_module(object_key):
            source.require("read")
            return RecordPage((), 0, source.policy.revision)
        target = replace(source, definition=source.graph.definition(object_key))
        unrestricted = target.scope("read") == "all" and source.actor_id is not None
        if (
            unrestricted
            and record_ids is None
            and not selected
            and source.actor_id is not None
        ):
            return await self.page(
                source.actor_id, object_key, query, related=related, reference=True
            )
        if unrestricted and source.actor_id is not None:
            target = await self._authorization.resolve(
                source.actor_id, object_key, reference=True
            )
            target.require("read")
            plan = target.query_plan(
                query.filters,
                sort_field=query.sort_field,
                sort_direction=query.sort_direction,
                search=query.search,
            )
            rows, total = await self._reader.page(
                replace(
                    plan,
                    selection=replace(
                        plan.selection,
                        related=related,
                        record_ids=record_ids,
                        related_or_visible=selected,
                    ),
                ),
                query.limit,
                query.offset,
                reference_projection(target),
            )
            return RecordPage(
                tuple(
                    [
                        await self._related_record(
                            target, row, readable=True, minimal=True
                        )
                        for row in rows
                    ]
                ),
                total,
                target.policy.revision,
            )
        if query.filters or query.search or query.sort_field:
            # Hidden target fields must not become filter/search side channels.
            raise AccessDeniedError
        selection = RecordSelection(
            related=related,
            record_ids=record_ids,
            related_or_visible=selected,
            visibility=(
                target.selection("read").visibility
                if selected or object_key == "Tag"
                else ()
            ),
            privacy=target.selection().privacy,
        )
        rows = await self._reader.list(
            object_key,
            query.limit,
            query.offset,
            selection=selection,
            projection=reference_projection(target)
            if record_ids is not None
            else target.read_projection(reference_label=object_key != "Tag"),
        )
        total = await self._reader.count(object_key, selection=selection)
        readable_ids: set[UUID] = (
            await self._reader.visible_ids(
                object_key,
                tuple(row.id for row in rows),
                target.selection("read"),
            )
            if rows and target.allows("read")
            else set()
        )
        items = tuple(
            [
                await self._related_record(
                    target,
                    row,
                    readable=row.id in readable_ids,
                    minimal=record_ids is not None,
                )
                for row in rows
            ]
        )
        if (
            record_ids is None
            and related.reverse
            and related.relation.spec.target_field == "subtasks"
        ):
            items = await self._with_subtask_counts(target, items)
        return RecordPage(items, total, source.policy.revision)

    async def require_readable_anchors(
        self, decision: RecordDecision, record_ids: tuple[UUID, ...]
    ) -> None:
        decision.require("read")
        visible = await self._reader.visible_ids(
            decision.definition.key, record_ids, decision.selection("read")
        )
        if visible != set(record_ids):
            fail_not_found("A relation anchor was not found or is not readable")

    async def require_version(
        self, decision: RecordDecision, record_id: UUID, expected_version: int
    ) -> int:
        decision.require("read")
        record = await self._reader.get(
            decision.definition.key,
            record_id,
            selection=decision.selection("read"),
            projection=RecordProjection(decision.definition.id, frozenset()),
        )
        if record.version != expected_version:
            fail_conflict("The record changed; refresh its field value")
        return record.version

    async def related_labels_batch(
        self,
        source: RecordDecision,
        object_key: str,
        related: RelatedToBatch,
        *,
        limit: int = 50,
        minimal: bool = False,
    ) -> dict[UUID, RecordPage]:
        """Group relation previews without changing restricted-reference semantics."""
        if source.graph is None or not source.can_reference_module(object_key):
            source.require("read")
            return {
                anchor.record_id: RecordPage((), 0, source.policy.revision)
                for anchor in related.anchors
            }
        target = replace(source, definition=source.graph.definition(object_key))
        unrestricted = target.scope("read") == "all" and source.actor_id is not None
        if unrestricted and source.actor_id is not None:
            target = await self._authorization.resolve(
                source.actor_id, object_key, reference=True
            )
            target.require("read")
        pages = await self._reader.related_previews(
            object_key,
            related,
            selection=(
                target.selection("read")
                if unrestricted or object_key == "Tag"
                else target.selection()
            ),
            limit=limit,
            projection=reference_projection(target)
            if minimal
            else target.read_projection(reference_label=object_key != "Tag"),
        )
        ids = tuple({row.id for page in pages.values() for row in page.items})
        readable: set[UUID] = (
            set(ids)
            if unrestricted
            else await self._reader.visible_ids(
                object_key, ids, target.selection("read")
            )
            if ids and target.allows("read")
            else set()
        )
        result: dict[UUID, RecordPage] = {}
        for anchor_id, page in pages.items():
            result[anchor_id] = RecordPage(
                tuple(
                    [
                        await self._related_record(
                            target, row, readable=row.id in readable, minimal=minimal
                        )
                        for row in page.items
                    ]
                ),
                page.total,
                target.policy.revision if unrestricted else source.policy.revision,
            )
        return result

    async def _related_record(
        self,
        target: RecordDecision,
        row: RecordResult,
        *,
        readable: bool,
        minimal: bool = False,
    ) -> RecordResult:
        if readable:
            result = replace(
                await self._calculations.project(target, row),
                model_revision=target.model_revision,
            )
        else:
            epoch = datetime(1970, 1, 1, tzinfo=UTC)
            result = replace(
                row,
                values={},
                version=1,
                created_at=epoch,
                updated_at=epoch,
                created_by=None,
                updated_by=None,
                reference_label=str(
                    row.values.get(target.definition.title_field) or row.id
                ),
                reference_readable=False,
            )
        if not minimal:
            return result
        title = result.values.get(target.definition.title_field)
        label = result.reference_label or (
            title if isinstance(title, str) and title.strip() else str(result.id)
        )
        return replace(
            result,
            values={"recordImage": result.values["recordImage"]}
            if "recordImage" in result.values
            else {},
            model_revision=target.model_revision,
            reference_label=label,
            reference_presentation=reference_presentation(target, result),
            relation_previews=None,
        )

    async def hydrate(
        self,
        decision: RecordDecision,
        rows: tuple[RecordResult, ...],
        options: RelationHydration,
    ) -> tuple[RecordResult, ...]:
        """Decorate already-readable anchors inside their existing query operation."""
        fields = options.fields
        if fields is None:
            fail_value("Record hydration requires explicit fields")
        limit = bounded_preview_limit(len(rows), len(fields), options.limit)
        previews: dict[UUID, dict[str, RelationPreview | None]] = {
            row.id: dict.fromkeys(fields) for row in rows
        }
        if rows:
            anchors = tuple(RecordReference(row.object_key, row.id) for row in rows)
            for key, (relation, reverse) in hydration_endpoints(
                decision, options
            ).items():
                endpoint = RelationEndpoint(relation, anchors[0], reverse)
                try:
                    require_endpoint_read(decision, endpoint)
                except AccessDeniedError:
                    continue
                targets = (
                    (relation.source.key,)
                    if reverse
                    else tuple(target.key for target in active_targets(relation))
                )
                totals = dict.fromkeys(previews, 0)
                items: dict[UUID, list[RecordResult]] = {row.id: [] for row in rows}
                # Sequential nested reads share this UoW and compiled decision;
                # never fan one AsyncSession into parallel target tasks.
                for target in targets:
                    for index in range(0, len(anchors), MAX_HYDRATED_ANCHORS):
                        batch = anchors[index : index + MAX_HYDRATED_ANCHORS]
                        pages = await self.related_labels_batch(
                            decision,
                            target,
                            RelatedToBatch(relation, batch, reverse),
                            limit=limit,
                            minimal=True,
                        )
                        for anchor in batch:
                            page = pages[anchor.record_id]
                            totals[anchor.record_id] += page.total
                            selected = items[anchor.record_id]
                            selected.extend(page.items[: limit - len(selected)])
                for row in rows:
                    selected = tuple(items[row.id])
                    previews[row.id][key] = RelationPreview(
                        selected,
                        totals[row.id],
                        len(selected) == totals[row.id],
                        row.version,
                        decision.policy.revision,
                        decision.model_revision,
                        targets,
                    )
        return tuple(replace(row, relation_previews=previews[row.id]) for row in rows)
