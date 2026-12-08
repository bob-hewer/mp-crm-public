"""Bounded Formula/Lookup/Rollup evaluation and dependency witnesses, without SQL."""

from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from decimal import Decimal
from fractions import Fraction
from typing import TYPE_CHECKING, cast
from uuid import UUID
from zoneinfo import ZoneInfo

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.excel import evaluate_excel
from mp_crm.calculations.expression_state import (
    ExpressionCopy,
    ExpressionState,
    SavedWitnesses,
    template_revision,
)
from mp_crm.calculations.expression_template import DATE_FORMATS
from mp_crm.calculations.field_value import value_field
from mp_crm.calculations.interpreter import Budget, evaluate, scalar_order
from mp_crm.calculations.lookup_state import LookupState
from mp_crm.calculations.numeric import bounded, rational
from mp_crm.calculations.value_codec import (
    output,
    preserved_contact_output,
    template_text,
)
from mp_crm.fields.catalogue import CONTACT_TYPES
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.field_catalogue import record_field_value
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable, Callable, Sequence

    from mp_crm.calculations.catalogue import CalculationCatalogue, CalculationNode
    from mp_crm.calculations.expression_state import RelationEdges
    from mp_crm.calculations.expression_template import (
        ExpressionTag,
        ExpressionTemplate,
    )
    from mp_crm.calculations.i_data_source import ICalculationDataSource
    from mp_crm.calculations.paths import CalculationPath, PathStep
    from mp_crm.calculations.type_checker import CheckedProgram
    from mp_crm.records.models import FieldDefinition, RecordResult, ScalarValue


MAX_RECORDS = 1000
FRONTIER_BATCH = 32


@dataclass(frozen=True, slots=True)
class Witness:
    reference: RecordReference
    field_key: str | None


@dataclass(frozen=True, slots=True)
class EvaluationOptions:
    lookup_state: (
        Callable[[RecordReference, FieldDefinition], Awaitable[LookupState | None]]
        | None
    ) = None
    force_fields: frozenset[tuple[str, str]] = frozenset()
    freeze_fields: frozenset[tuple[str, str]] = frozenset()
    copy_targets: frozenset[tuple[RecordReference, str]] = frozenset()
    targets: frozenset[tuple[RecordReference, str]] | None = None
    expression_state: (
        Callable[[RecordReference, FieldDefinition], Awaitable[ExpressionState | None]]
        | None
    ) = None
    expression_number: (
        Callable[[RecordReference, FieldDefinition, bool], Awaitable[int]] | None
    ) = None
    batch_roots: tuple[RecordReference, ...] = ()
    new_expression_record: RecordReference | None = None
    evaluation_time: datetime | None = None


class CalculationEngine:
    def __init__(
        self,
        catalogue: CalculationCatalogue,
        source: ICalculationDataSource,
        budget: Budget | None = None,
        *,
        raw_roots: Sequence[RecordResult] = (),
        options: EvaluationOptions | None = None,
    ) -> None:
        self.catalogue = catalogue
        self.source = source
        self.budget = budget if budget is not None else Budget()
        self._memo: dict[tuple[RecordReference, str], ScalarValue] = {}
        self._rows: dict[RecordReference, RecordResult | None] = {}
        self._loaded: dict[RecordReference, RecordResult | None] = {}
        self._witnesses: dict[tuple[RecordReference, str], frozenset[Witness]] = {}
        self._active: set[tuple[RecordReference, str]] = set()
        self._related: dict[
            tuple[RecordReference, str], tuple[RecordReference, ...]
        ] = {}
        self._related_size = 0
        self._frontier_fanout: dict[tuple[UUID, bool], int] = {}
        options = options or EvaluationOptions()
        self._lookup_state = options.lookup_state
        self._force_fields = options.force_fields
        self._freeze_fields = options.freeze_fields
        self._copy_targets = options.copy_targets
        self._targets = options.targets
        self._expression_state = options.expression_state
        self._expression_number = options.expression_number
        self._new_expression_record = options.new_expression_record
        self._evaluation_time = options.evaluation_time
        self.expression_changes: dict[tuple[RecordReference, str], ExpressionState] = {}
        self.lookup_changes: dict[tuple[RecordReference, UUID], LookupState] = {}
        self._path_fingerprints: dict[tuple[RecordReference, int], str] = {}
        self._path_edges: dict[tuple[RecordReference, int], RelationEdges] = {}
        self._root_references = (
            options.batch_roots
            or tuple(
                dict.fromkeys(
                    RecordReference(row.object_key, row.id) for row in raw_roots
                )
            )[:MAX_RECORDS]
        )
        self._root_offsets = {
            root: index for index, root in enumerate(self._root_references)
        }
        # Runtime supplies only immediate, unprojected RecordReader roots.
        # Seed loading, never logical visits: record() still owns limits/budget.
        for row in raw_roots:
            reference = RecordReference(row.object_key, row.id)
            if reference in self._loaded:
                continue
            if len(self._loaded) == MAX_RECORDS:
                break
            self._loaded[reference] = replace(row, values=deepcopy(row.values))

    async def prefetch(self, references: tuple[RecordReference, ...]) -> None:
        pending = tuple(
            reference
            for reference in dict.fromkeys(references)
            if reference not in self._rows and reference not in self._loaded
        )[:MAX_RECORDS]
        if not pending:
            return
        # Loading is not a logical visit: budget/record limits still apply at
        # record(), in the original traversal order, even for absent rows.
        capacity = MAX_RECORDS - len(pending)
        while len(self._loaded) > capacity:
            self._loaded.pop(next(iter(self._loaded)))
        self._loaded.update(await self.source.records_by_reference(pending))

    def begin_result(self) -> None:
        """Bound logical visits per root while retaining bounded batch prefetch.

        The operation's CPU budget and relation frontier cache remain shared.
        Result memo/witnesses cannot bypass a subsequent root's visit limit.
        """
        self._loaded.update(self._rows)
        while len(self._loaded) > MAX_RECORDS:
            self._loaded.pop(next(iter(self._loaded)))
        self._rows.clear()
        self._memo.clear()
        self._witnesses.clear()
        self._path_fingerprints.clear()
        self._path_edges.clear()

    async def record(self, reference: RecordReference) -> RecordResult | None:
        if reference not in self._rows:
            if len(self._rows) >= MAX_RECORDS:
                error_message = "Calculation exceeds 1000 related records"
                raise CalculationLimitError(error_message)
            self.budget.spend()
            self._rows[reference] = (
                self._loaded.pop(reference)
                if reference in self._loaded
                else await self.source.record(reference)
            )
        return self._rows[reference]

    async def related(
        self, reference: RecordReference, step: PathStep
    ) -> tuple[RecordReference, ...]:
        address = (reference, step.field_key)
        if address in self._related:
            return self._related[address]
        rows = await self.source.related(reference, step)
        # Bound both empty anchors and retained edges. Never share across engines:
        # mutation, preview and read each own their data snapshot.
        self._remember_related(address, rows)
        return rows

    def _remember_related(
        self, address: tuple[RecordReference, str], rows: tuple[RecordReference, ...]
    ) -> None:
        size = 1 + len(rows)
        if address in self._related or size > MAX_RECORDS:
            return
        while self._related_size + size > MAX_RECORDS:
            discarded = self._related.pop(next(iter(self._related)))
            self._related_size -= 1 + len(discarded)
        self._related[address] = rows
        self._related_size += size

    async def _frontier(
        self, references: tuple[RecordReference, ...], step: PathStep
    ) -> AsyncIterator[tuple[RecordReference, tuple[RecordReference, ...]]]:
        # Bound temporary edges even when many parents share a large collection.
        # Prefetch is not a logical visit; witnesses/limits/budget keep their order.
        signature = (step.relation.id, step.reverse)
        start = 0
        while start < len(references):
            if self.budget.remaining <= 0:
                self.budget.spend()
            observed = self._frontier_fanout.get(signature)
            # Sample before speculating. Wide paths cannot retain lookahead and
            # would otherwise repeatedly fetch the same future memberships.
            batch_size = (
                min(FRONTIER_BATCH, max(1, MAX_RECORDS // (observed + 1)))
                if observed is not None
                else 1
            )
            batch = references[start : start + batch_size]
            start += len(batch)
            # Inserting new memberships may evict an entry needed by this batch.
            retained = {
                item: self._related[item, step.field_key]
                for item in batch
                if (item, step.field_key) in self._related
            }
            missing = tuple(
                item for item in batch if (item, step.field_key) not in self._related
            )
            if missing and len(batch) == 1:
                # The earlier step prefetched neighboring roots' targets. They
                # can seed this step even when they are not initial page roots.
                offset = self._root_offsets.get(batch[0])
                neighbors = (
                    self._loaded if offset is None else self._root_references[offset:]
                )
                missing = tuple(
                    dict.fromkeys(
                        (
                            *missing,
                            *(
                                root
                                for root in neighbors
                                if root.object_key == step.object_key
                                and (root, step.field_key) not in self._related
                            ),
                        )
                    )
                )[:batch_size]
            loaded: dict[RecordReference, tuple[RecordReference, ...]] = (
                await self.source.related_many(missing, step) if missing else {}
            )
            for item, rows in loaded.items():
                self._remember_related((item, step.field_key), rows)
            groups: dict[RecordReference, tuple[RecordReference, ...]] = {
                item: retained[item] if item in retained else loaded.get(item, ())
                for item in batch
            }
            observed_rows = (*loaded.values(), *groups.values())
            self._frontier_fanout[signature] = max(
                observed or 0, *(len(rows) for rows in observed_rows)
            )
            await self.prefetch(
                tuple(
                    dict.fromkeys(
                        target
                        for rows in observed_rows
                        if len(rows) <= MAX_RECORDS
                        for target in rows
                    )
                )
            )
            for item, rows in groups.items():
                yield item, rows

    async def targets(
        self,
        reference: RecordReference,
        path: CalculationPath,
    ) -> tuple[tuple[RecordReference, ...], set[Witness]]:
        current = (reference,)
        witnesses: set[Witness] = set()
        edges: list[tuple[str, str, str, tuple[str, ...]]] = []
        for step in path.steps:
            following: set[RecordReference] = set()
            async for item, rows in self._frontier(current, step):
                witnesses.add(Witness(item, step.field_key))
                self.budget.spend()
                if len(rows) > MAX_RECORDS:
                    error_message = "Calculation collection exceeds 1000 records"
                    raise CalculationLimitError(error_message)
                edges.append(
                    (
                        item.object_key,
                        str(item.record_id),
                        step.field_key,
                        tuple(str(target.record_id) for target in sorted(rows)),
                    )
                )
                await self.prefetch(rows)
                for target in rows:
                    row = await self.record(target)
                    if row is not None and row.deleted_at is None:
                        following.add(target)
                        witnesses.add(Witness(target, None))
            if len(following) > MAX_RECORDS:
                error_message = "Calculation collection exceeds 1000 records"
                raise CalculationLimitError(error_message)
            current = tuple(sorted(following))
        address = (reference, id(path))
        self._path_edges[address] = tuple(sorted(edges))
        self._path_fingerprints[address] = hashlib.sha256(
            json.dumps(edges, separators=(",", ":")).encode()
        ).hexdigest()
        return current, witnesses

    async def reference_value(
        self,
        reference: RecordReference,
        path: CalculationPath,
    ) -> tuple[object, set[Witness]]:
        targets, witnesses = await self.targets(reference, path)
        if path.field_key is None:
            return targets, witnesses
        values: list[ScalarValue] = []
        for target in targets:
            witnesses.add(Witness(target, path.field_key))
            values.append(await self.value(target, path.field_key))
            witnesses.update(self._witnesses.get((target, path.field_key), ()))
        if not path.many:
            if len(values) > 1:
                error_message = "To-one calculation encountered multiple targets"
                raise CalculationError(error_message)
            return (values[0] if values else None), witnesses
        return tuple(values), witnesses

    async def value(self, reference: RecordReference, field_key: str) -> ScalarValue:
        address = (reference, field_key)
        if address in self._memo:
            return self._memo[address]
        if address in self._active:
            error_message = "Cycle encountered during calculation"
            raise CalculationError(error_message)
        self.budget.spend()
        row = await self.record(reference)
        if row is None:
            return None
        field = self.catalogue.field(reference.object_key, field_key)
        if (
            not field.virtual
            and self._targets is not None
            and address not in self._targets
        ):
            return record_field_value(row, field_key)
        if (
            field.calculation is not None
            and field.calculation.mode != "sync"
            and (reference, field_key) not in self._copy_targets
        ):
            return record_field_value(row, field_key)
        if (
            not field.computed
            or (reference.object_key, field_key) in self._freeze_fields
        ):
            return record_field_value(row, field_key)
        self._active.add(address)
        node = self.catalogue.nodes[(reference.object_key, field_key)]
        value, witnesses = await self._calculate(reference, node)
        result = await self._checked_output(reference, field, value)
        self._memo[address] = result
        self._witnesses[address] = frozenset(witnesses)
        self._active.remove(address)
        return result

    async def _checked_output(
        self, reference: RecordReference, field: FieldDefinition, value: object
    ) -> ScalarValue:
        try:
            result = output(field, value)
        except ValueValidationError:
            if not await self._preserved_lookup(reference, field, value):
                raise
        else:
            if encode(result) == encode(cast("ScalarValue", value)) or not (
                await self._preserved_lookup(reference, field, value)
            ):
                return result
        return preserved_contact_output(field, value)

    async def _preserved_lookup(
        self,
        reference: RecordReference,
        field: FieldDefinition,
        value: object,
        seen: frozenset[tuple[RecordReference, str]] = frozenset(),
    ) -> bool:
        address = (reference, field.key)
        node = self.catalogue.nodes.get((reference.object_key, field.key))
        if (
            field.type != "lookup"
            or field.value_type not in CONTACT_TYPES
            or node is None
            or node.path is None
            or node.path.field_key is None
            or address in seen
        ):
            return False
        self.budget.spend()
        raw = encode(cast("ScalarValue", value))
        if await self.source.preserved_contact_value(reference, field.key, raw):
            return True
        targets, _ = await self.targets(reference, node.path)
        key = node.path.field_key
        selected = tuple([await self.value(target, key) for target in targets])
        projected = lookup_value(selected, many=node.path.many, budget=self.budget)
        if encode(cast("ScalarValue", projected)) != raw:
            return False
        preserved = False
        for target, item in zip(targets, selected, strict=True):
            source_field = self.catalogue.field(target.object_key, key)
            encoded = encode(item)
            try:
                if encode(decode(source_field, encoded)) == encoded:
                    continue
            except ValueValidationError:
                pass
            if not (
                await self.source.preserved_contact_value(target, key, encoded)
                or await self._preserved_lookup(
                    target, source_field, item, seen | {address}
                )
            ):
                return False
            preserved = True
        return preserved

    async def _calculate(
        self,
        reference: RecordReference,
        node: CalculationNode,
    ) -> tuple[object, set[Witness]]:
        witnesses: set[Witness] = set()
        if node.spec.template is not None:
            return await self._render_expression(reference, node)
        if node.program is not None:
            return await self._formula_value(reference, node, node.program)
        path = node.path
        if path is None:
            error_message = "Calculation has no source path"
            raise CalculationError(error_message)
        targets, witnesses = await self.targets(reference, path)
        if (
            node.spec.kind == "lookup"
            and node.spec.mode != "sync"
            and await self._keep_lookup(reference, node, targets)
        ):
            row = await self.record(reference)
            return (row.values.get(node.field_key) if row else None), witnesses
        selected: list[ScalarValue] = []
        for target in targets:
            included, used = await self._included(target, node)
            witnesses.update(used)
            if path.field_key is None:
                value = 1
            else:
                witnesses.add(Witness(target, path.field_key))
                value = await self.value(target, path.field_key)
                witnesses.update(self._witnesses.get((target, path.field_key), ()))
            if included:
                selected.append(value)
        if node.spec.kind == "lookup":
            return lookup_value(
                tuple(selected), many=path.many, budget=self.budget
            ), witnesses
        return aggregate_value(
            node.spec.aggregate, tuple(selected), budget=self.budget
        ), witnesses

    async def _formula_value(
        self, reference: RecordReference, node: CalculationNode, program: CheckedProgram
    ) -> tuple[object, set[Witness]]:
        inputs: dict[str, object] = {}
        witnesses: set[Witness] = set()
        # Resolve all declared dependencies, including lazy branch references.
        # Branch laziness affects arithmetic, never access-control visibility.
        for name, path in node.paths:
            value, used = await self.reference_value(reference, path)
            inputs[name] = rational(value) if isinstance(value, Decimal) else value
            witnesses.update(used)
        strict = node.spec.authored_expression.strict_arithmetic
        evaluation_time = None
        if strict and program.clock_dependent:
            # All clock-dependent values in one read share its time.
            self._evaluation_time = self._evaluation_time or datetime.now(UTC)
            evaluation_time = self._evaluation_time
        result = evaluate(
            program.program,
            inputs,
            self.budget,
            strict_arithmetic=strict,
            evaluation_time=evaluation_time,
        )
        return result, witnesses

    async def _render_expression(
        self, reference: RecordReference, node: CalculationNode
    ) -> tuple[object, set[Witness]]:
        template = node.spec.template
        row = await self.record(reference)
        if template is None or row is None:
            return None, set()
        field = self.catalogue.field(reference.object_key, node.field_key)
        previous = await self._expression_state_for(reference, field)
        revision = template_revision(template)
        rebuilding = (reference.object_key, node.field_key) in self._force_fields
        if previous is None and not (
            rebuilding
            or reference == self._new_expression_record
            or row.draft_record_id is not None
        ):
            return record_field_value(row, node.field_key), set()
        if (
            previous is not None
            and previous.revision != revision
            and not rebuilding
            and not previous.retype_pending
        ):
            return record_field_value(row, node.field_key), _decode_witnesses(
                previous.witnesses
            )
        number = (
            previous.number if previous is not None and template.has_number else None
        )
        if number is None and template.has_number and row.draft_record_id is not None:
            reserved = row.expression_numbers.get(field.key)
            if reserved is None:
                return None, set()
            number = int(reserved)
        if number is None and template.has_number:
            number = (
                await self._expression_number(reference, field, rebuilding)
                if self._expression_number
                else template.start
            )
        result, copies, witnesses = await self._expression_tags(
            row, node, template, number, previous
        )
        state = ExpressionState(revision, number, copies, _encode_witnesses(witnesses))
        if state != previous:
            self.expression_changes[(reference, node.field_key)] = state
        return result, witnesses

    async def _expression_state_for(
        self, reference: RecordReference, field: FieldDefinition
    ) -> ExpressionState | None:
        return (
            await self._expression_state(reference, field)
            if self._expression_state
            else None
        )

    async def _expression_tags(
        self,
        row: RecordResult,
        node: CalculationNode,
        template: ExpressionTemplate,
        number: int | None,
        previous: ExpressionState | None,
    ) -> tuple[object, dict[str, ExpressionCopy], set[Witness]]:
        reference = RecordReference(row.object_key, row.id)
        paths = dict(node.paths)
        programs = dict(node.tag_programs)
        copies: dict[str, ExpressionCopy] = {}
        witnesses: set[Witness] = set()
        texts: dict[str, str] = {}
        values: dict[str, object] = {}
        for tag in template.tags:
            self.budget.spend()
            if tag.kind == "field":
                saved = previous.copies.get(tag.id) if previous is not None else None
                path = paths[tag.path]
                value, used, copy = await self._expression_source(
                    reference, tag, path, saved, typed=node.excel is not None
                )
                if copy is not None:
                    copies[tag.id] = copy
                witnesses.update(used)
                text = template_text(value)
            elif tag.kind == "formula":
                value, used = await self._expression_formula(
                    reference, programs[tag.id], paths
                )
                witnesses.update(used)
                text = template_text(value)
            elif tag.kind == "number":
                value = number
                text = str(number).zfill(tag.digits)
            elif tag.kind == "date":
                text = row.created_at.astimezone(ZoneInfo(template.time_zone)).strftime(
                    DATE_FORMATS[tag.date]
                )
                value = text
            else:
                value = text = tag.text
            texts[tag.id] = text
            values[tag.id] = value
        result = (
            evaluate_excel(node.excel, values, texts)
            if node.excel is not None
            else "".join(texts.values())
        )
        return result, copies, witnesses

    async def _expression_formula(
        self,
        reference: RecordReference,
        program: CheckedProgram,
        paths: dict[str, CalculationPath],
    ) -> tuple[object, set[Witness]]:
        inputs: dict[str, object] = {}
        witnesses: set[Witness] = set()
        for name in program.references:
            value, used = await self.reference_value(reference, paths[name])
            inputs[name] = rational(value) if isinstance(value, Decimal) else value
            witnesses.update(used)
        return evaluate(program.program, inputs, self.budget), witnesses

    async def _expression_source(
        self,
        reference: RecordReference,
        tag: ExpressionTag,
        path: CalculationPath,
        saved: ExpressionCopy | None,
        *,
        typed: bool,
    ) -> tuple[object, set[Witness], ExpressionCopy | None]:
        def saved_value(copy: ExpressionCopy) -> object:
            if not typed or path.field_key is None:
                return copy.value
            field = value_field(self.catalogue.field(path.target_key, path.field_key))
            if field.type in {
                "short_text",
                "long_text",
                "enum",
                "url",
                "email",
                "phone",
                "uuid",
                "auto_number",
            }:
                return copy.value
            if not copy.value:
                return None
            wire = (
                copy.value == "true"
                if field.type == "boolean"
                else int(copy.value)
                if field.type in {"integer", "duration"}
                else copy.value
            )
            return decode(field, wire)

        if tag.mode == "sync":
            value, witnesses = await self.reference_value(reference, path)
            return value, witnesses, None
        matching = (
            saved is not None and saved.path == tag.path and saved.mode == tag.mode
        )
        if matching and tag.mode == "copy_once" and saved is not None:
            return saved_value(saved), _decode_witnesses(saved.witnesses), saved
        targets, _ = await self.targets(reference, path)
        address = (reference, id(path))
        fingerprint = self._path_fingerprints[address]
        edges = (
            self._path_edges[address] if tag.mode == "copy_on_relation_change" else None
        )
        if (
            matching
            and saved is not None
            and (
                saved.edges == edges
                if saved.edges is not None
                else saved.fingerprint == fingerprint
            )
        ):
            return saved_value(saved), _decode_witnesses(saved.witnesses), saved
        value, witnesses = await self.reference_value(reference, path)
        text = template_text(value)
        if tag.mode == "copy_once" and not targets:
            return value, witnesses, None
        copy = ExpressionCopy(
            tag.path,
            tag.mode,
            fingerprint,
            text,
            _encode_witnesses(witnesses),
            edges,
        )
        return value, witnesses, copy

    async def _keep_lookup(
        self,
        reference: RecordReference,
        node: CalculationNode,
        targets: tuple[RecordReference, ...],
    ) -> bool:
        field = self.catalogue.field(reference.object_key, node.field_key)
        previous = (
            await self._lookup_state(reference, field) if self._lookup_state else None
        )
        fingerprint = self._path_fingerprints[(reference, id(node.path))]
        forced = (reference.object_key, field.key) in self._force_fields
        keep = (
            previous is not None
            and not forced
            and (
                previous.mode != node.spec.mode
                or previous.path != node.spec.path
                or (
                    previous.copied
                    and (
                        node.spec.mode == "copy_once"
                        or previous.fingerprint == fingerprint
                    )
                )
            )
        )
        state = LookupState(
            node.spec.mode,
            node.spec.path,
            fingerprint,
            bool(targets) or node.spec.mode == "copy_on_relation_change" or keep,
        )
        if state != previous:
            self.lookup_changes[(reference, field.id)] = state
        return keep

    async def _included(
        self, target: RecordReference, node: CalculationNode
    ) -> tuple[bool, set[Witness]]:
        witnesses: set[Witness] = set()
        included = True
        if node.filters and node.filter_definition is not None:
            condition_values: dict[str, object] = {}
            sources: dict[str, ScalarValue | tuple[ScalarValue, ...]] = {}
            for name, condition_path in node.filter_paths:
                resolved_value, used = await self.reference_value(
                    target, condition_path
                )
                if condition_path.many:
                    sources[name] = cast("tuple[ScalarValue, ...]", resolved_value)
                else:
                    scalar = cast("ScalarValue", resolved_value)
                    sources[name] = scalar
                    condition_values[name] = encode(scalar)
                witnesses.update(used)
            included = matches_filters(
                node.filters,
                condition_values,
                node.filter_definition,
                ConditionContext(
                    record_id=target.record_id,
                    object_key=target.object_key,
                    sources=sources,
                ),
            )
        return included, witnesses

    async def witnesses(
        self, reference: RecordReference, field_key: str
    ) -> frozenset[Witness]:
        return await self._trace(reference, field_key, set())

    async def _trace(
        self,
        reference: RecordReference,
        field_key: str,
        active: set[tuple[RecordReference, str]],
    ) -> frozenset[Witness]:
        address = (reference, field_key)
        if address in self._witnesses:
            return self._witnesses[address]
        if address in active:
            error_message = "Cycle encountered during dependency visibility"
            raise CalculationError(error_message)
        node = self.catalogue.nodes.get((reference.object_key, field_key))
        if node is None:
            return frozenset()
        if node.spec.template is not None:
            return await self._trace_expression(reference, node, active)
        active.add(address)
        self.budget.spend()
        used: set[Witness] = set()
        for _, path in node.paths:
            used.update(await self._trace_path(reference, path, active))
        if node.path is not None:
            targets, visited = await self.targets(reference, node.path)
            used.update(visited)
            for target in targets:
                if node.path.field_key is not None:
                    used.add(Witness(target, node.path.field_key))
                    used.update(await self._trace(target, node.path.field_key, active))
                for _, path in node.filter_paths:
                    used.update(await self._trace_path(target, path, active))
        active.remove(address)
        result = frozenset(used)
        self._witnesses[address] = result
        return result

    async def _trace_expression(
        self,
        reference: RecordReference,
        node: CalculationNode,
        active: set[tuple[RecordReference, str]],
    ) -> frozenset[Witness]:
        address = (reference, node.field_key)
        state = await self._expression_state_for(
            reference, self.catalogue.field(reference.object_key, node.field_key)
        )
        if state is not None:
            result = frozenset(_decode_witnesses(state.witnesses))
        else:
            active.add(address)
            used: set[Witness] = set()
            for _, path in node.paths:
                used.update(await self._trace_path(reference, path, active))
            active.remove(address)
            result = frozenset(used)
        self._witnesses[address] = result
        return result

    async def _trace_path(
        self,
        reference: RecordReference,
        path: CalculationPath,
        active: set[tuple[RecordReference, str]],
    ) -> frozenset[Witness]:
        targets, used = await self.targets(reference, path)
        if path.field_key is not None:
            for target in targets:
                used.add(Witness(target, path.field_key))
                used.update(await self._trace(target, path.field_key, active))
        return frozenset(used)


def _decode_witnesses(values: SavedWitnesses) -> set[Witness]:
    return {
        Witness(RecordReference(object_key, UUID(record_id)), field)
        for object_key, record_id, field in values
    }


def _encode_witnesses(witnesses: set[Witness]) -> SavedWitnesses:
    return tuple(
        (item.reference.object_key, str(item.reference.record_id), item.field_key)
        for item in sorted(
            witnesses,
            key=lambda item: (
                item.reference.object_key,
                item.reference.record_id,
                item.field_key or "",
            ),
        )
    )


def lookup_value(
    values: tuple[ScalarValue, ...], *, many: bool, budget: Budget | None = None
) -> object:
    if not many:
        if len(values) > 1:
            error_message = "Scalar lookup has more than one result"
            raise CalculationError(error_message)
        return values[0] if values else None
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        if value is None:
            continue
        items = value if isinstance(value, tuple) else (value,)
        for item in items:
            if budget is not None:
                budget.spend()
            if not isinstance(item, str):
                error_message = "Collection lookup requires strings"
                raise CalculationError(error_message)
            if item not in seen:
                seen.add(item)
                result.append(item)
                if len(result) > MAX_RECORDS:
                    error_message = "Lookup exceeds 1000 unique values"
                    raise CalculationLimitError(error_message)
    return tuple(result)


def aggregate_value(
    aggregate: str, values: tuple[ScalarValue, ...], *, budget: Budget | None = None
) -> object:
    if budget is not None:
        budget.spend(len(values))
    nonnull = tuple(value for value in values if value is not None)
    if aggregate == "count":
        return len(values)
    if aggregate == "count_distinct":
        return len(
            {
                ("document", json.dumps(value, sort_keys=True, ensure_ascii=False))
                if isinstance(value, dict)
                else ("scalar", value)
                for value in nonnull
            }
        )
    if aggregate in {"sum", "avg"}:
        total = Fraction(0)
        for value in nonnull:
            total = bounded(total + rational(value))
        return (
            total
            if aggregate == "sum"
            else (bounded(total / len(nonnull)) if nonnull else None)
        )
    if not nonnull:
        return None
    result = nonnull[0]
    for candidate in nonnull[1:]:
        order = scalar_order(candidate, result)
        if (aggregate == "min" and order < 0) or (aggregate == "max" and order > 0):
            result = candidate
    return result
