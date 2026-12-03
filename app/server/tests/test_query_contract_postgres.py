"""Independent query oracles across bounded adapters and live view mutations."""

from __future__ import annotations

import asyncio
from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.presentation.navigation import Navigation
from mp_crm.records.repository import RecordRepository
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import ENTITY, apply, create, document, grant, setup
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID

    import httpx

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = f"/api/views/{ENTITY}"
PAGE_SIZE = 50
FIXTURE_SIZE = 123
OPTIONS = ("todo", "in_progress", "done")


@pytest.mark.parametrize("view", ["kanban/board", "calendar/query"])
def test_one_applied_table_descriptor_per_view_operation(view: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await create(harness, case.admin_id, "Descriptor", start="2026-10-10T12:00:00Z")
        query: dict[str, object] = (
            {
                "start": "2026-10-01T00:00:00Z",
                "endExclusive": "2026-11-01T00:00:00Z",
                "timeZone": "UTC",
            }
            if view == "calendar/query"
            else {}
        )
        with patch("mp_crm.orm.query_tables.record_table", wraps=record_table) as build:
            payload(
                await client.post(
                    ROOT + "/" + view, headers=case.admin_headers, json=query
                )
            )
        builds = [call for call in build.call_args_list if call.args[0].key == ENTITY]
        assert len(builds) == 1

    run_http_scenario(scenario)


def payload(response: httpx.Response) -> dict[str, object]:
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("dict[str, object]", response.json())


def items(value: dict[str, object], key: str = "items") -> list[dict[str, object]]:
    return cast("list[dict[str, object]]", value[key])


async def assert_views(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    rows: dict[UUID, RecordResult],
    *,
    filtered: bool,
) -> None:
    # Expected membership/order/count/sum comes only from the fixture state.
    expected = sorted(
        (
            row
            for row in rows.values()
            if not filtered
            or ("Item" in str(row.values["name"]) and row.values["status"] == "todo")
        ),
        key=lambda row: (str(row.values["name"]), row.id),
    )
    query: dict[str, object] = {
        "sortField": "name",
        "sortDirection": "asc",
        **(
            {
                "search": "Item",
                "filters": [{"field": "status", "op": "eq", "value": "todo"}],
            }
            if filtered
            else {}
        ),
    }
    snapshot = await client.post(
        f"/api/records/{ENTITY}/selection",
        headers=headers,
        json=query | {"limit": 1, "offset": PAGE_SIZE},
    )
    assert snapshot.status_code == HTTPStatus.OK, snapshot.text
    assert dict(snapshot.json()) == {str(row.id): row.version for row in expected}
    table_ids: list[str] = []
    for offset in range(0, len(expected) or 1, PAGE_SIZE):
        page = payload(
            await client.post(
                ROOT + "/table/query",
                headers=headers,
                json=query | {"limit": PAGE_SIZE, "offset": offset},
            )
        )
        assert page["total"] == len(expected)
        table_ids.extend(str(row["id"]) for row in items(page))
    assert table_ids == [str(row.id) for row in expected]
    assert len(set(table_ids)) == len(table_ids)

    board = payload(
        await client.post(ROOT + "/kanban/board", headers=headers, json=query)
    )
    for column in items(board, "columns"):
        key = column["optionKey"]
        matches = [row for row in expected if row.values["status"] == key]
        assert column["count"] == len(matches)
        aggregate = cast("dict[str, object]", column["aggregate"])
        assert Decimal(str(aggregate["value"])) == sum(
            (Decimal(str(row.values["amount"])) for row in matches), Decimal(0)
        )
        first = next(page for page in items(board, "pages") if page["optionKey"] == key)
        cards = items(first)
        has_more = first["hasMore"]
        while has_more:
            page = payload(
                await client.post(
                    ROOT + "/kanban/cards",
                    headers=headers,
                    json=query
                    | {"optionKey": key, "limit": PAGE_SIZE, "offset": len(cards)},
                )
            )
            cards.extend(items(page))
            has_more = page["hasMore"]
        assert [row["id"] for row in cards] == [str(row.id) for row in matches]

    calendar = payload(
        await client.post(
            ROOT + "/calendar/query",
            headers=headers,
            json={
                "start": "2026-10-01T00:00:00Z",
                "endExclusive": "2026-11-01T00:00:00Z",
                "timeZone": "UTC",
                **{
                    key: value
                    for key, value in query.items()
                    if key in {"search", "filters"}
                },
            },
        )
    )
    expected_events = {
        str(row.id)
        for row in expected
        if str(row.values["start"]).startswith("2026-10")
    }
    assert {
        str(event["recordId"]) for event in items(calendar, "events")
    } == expected_events


def test_123_records_page_50_preserve_view_coverage_and_mutation_matrix() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("secret",))
        rows: dict[UUID, RecordResult] = {}
        for index in range(FIXTURE_SIZE):
            row = await create(
                harness,
                case.admin_id,
                f"Item {index:03}",
                status="todo" if index < FIXTURE_SIZE - 2 else OPTIONS[index % 3],
                amount=str(index + 1),
                start="2026-10-10T12:00:00Z",
                duration=3600,
            )
            rows[row.id] = row
        writer = await harness.container.get(RecordWriter)
        target = next(iter(rows.values()))
        for changes in (
            {},
            {"name": "Outside search"},
            {"status": "done"},
            {"name": "Item 999", "amount": "1001.00"},
            {"start": "2026-11-10T12:00:00Z"},
        ):
            if changes:
                target = await writer.update(
                    ENTITY, target.id, target.version, dict[str, object](changes)
                )
                rows[target.id] = target
            for filtered in (False, True):
                await assert_views(client, case.member_headers, rows, filtered=filtered)

    run_http_scenario(scenario, timeout=120)


@pytest.mark.parametrize("hidden", ["secret", "unknown"])
def test_bounded_selection_and_export_share_list_picker_acl(hidden: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        mine = await create(
            harness, case.admin_id, "Visible", owner=str(case.member_id)
        )
        await create(harness, case.admin_id, "Foreign", owner=str(case.admin_id))
        await grant(harness, case, scope="own", denied=("secret",))
        queries = await harness.container.get(AuthorizedRecordQueries)
        query = RecordQuery(
            filters=[{"field": "name", "op": "contains", "value": "Visible"}]
        )
        page = await queries.page(case.member_id, ENTITY, query)
        snapshot = await queries.selection_snapshot(case.member_id, ENTITY, query)
        assert snapshot == ((mine.id, mine.version),)
        selection = await queries.selection_page(case.member_id, ENTITY, query)
        exported = await queries.export_page(case.member_id, ENTITY, query, ("name",))
        assert selection.ids == (mine.id,) == tuple(row.id for row in page.items)
        assert selection.total == exported.total == page.total == 1
        assert exported.items[0].values == {"name": "Visible"}
        labels = await queries.labels(case.member_id, ENTITY, search="Visible")
        assert items(labels) == [{"id": str(mine.id), "label": "Visible"}]
        assert await queries.count(case.member_id, ENTITY, query.filters) == page.total
        probe = RecordQuery(filters=[{"field": hidden, "op": "eq", "value": "x"}])
        for operation in (
            queries.page(case.member_id, ENTITY, probe),
            queries.selection_snapshot(case.member_id, ENTITY, probe),
            queries.selection_page(case.member_id, ENTITY, probe),
            queries.export_page(case.member_id, ENTITY, probe, ("name",)),
            queries.export_page(case.member_id, ENTITY, query, (hidden,)),
            queries.count(case.member_id, ENTITY, probe.filters),
        ):
            with pytest.raises(AccessDeniedError):
                await operation

    run_http_scenario(scenario)


def test_page_count_fence_and_native_pagination_survive_concurrent_writes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case)
        writer = await harness.container.get(RecordWriter)
        original = sorted(
            [
                await writer.create(ENTITY, {"name": "Equal sort key"})
                for _ in range(PAGE_SIZE + 1)
            ],
            key=lambda row: (row.created_at, row.id),
        )
        queries = await harness.container.get(AuthorizedRecordQueries)
        repository = await harness.container.get(RecordRepository)
        selected, release, write_started = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        ordinary_list = repository.list

        def hold[**P](
            operation: Callable[P, Awaitable[list[RecordResult]]],
        ) -> Callable[P, Awaitable[list[RecordResult]]]:
            async def read(*args: P.args, **kwargs: P.kwargs) -> list[RecordResult]:
                rows = await operation(*args, **kwargs)
                selected.set()
                await release.wait()
                return rows

            return read

        async def write() -> RecordResult:
            write_started.set()
            await writer.update(ENTITY, original[0].id, 1, {"amount": "19.00"})
            return await writer.create(ENTITY, {"name": "Equal sort key"})

        with patch.object(repository, "list", side_effect=hold(ordinary_list)):
            reading = asyncio.create_task(
                queries.page(case.member_id, ENTITY, RecordQuery())
            )
            await asyncio.wait_for(selected.wait(), 5)
            writing = asyncio.create_task(write())
            try:
                await write_started.wait()
                await asyncio.sleep(0.05)
                assert not writing.done(), (
                    "The independent writer must wait for the read fence"
                )
            finally:
                release.set()
            first, inserted = await asyncio.gather(reading, writing)
        assert first.total == len(original)
        assert [row.id for row in first.items] == [
            row.id for row in original[:PAGE_SIZE]
        ]
        assert first.items[0].values["amount"] is None
        current = await queries.page(case.member_id, ENTITY, RecordQuery())
        tail = await queries.page(case.member_id, ENTITY, RecordQuery(offset=PAGE_SIZE))
        assert current.total == tail.total == len(original) + 1
        expected = sorted(
            [*original, inserted], key=lambda row: (row.created_at, row.id)
        )
        assert [row.id for row in [*current.items, *tail.items]] == [
            row.id for row in expected
        ]
        sorted_ids: list[UUID] = []
        for offset in (0, PAGE_SIZE):
            page = await queries.page(
                case.member_id, ENTITY, RecordQuery(offset=offset, sort_field="name")
            )
            sorted_ids.extend(row.id for row in page.items)
        assert sorted_ids == sorted([row.id for row in original] + [inserted.id])

    run_http_scenario(scenario, timeout=60)


def test_navigation_resolves_one_policy_context_for_all_entries() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        policies = await harness.container.get(IAccessRepository)
        with (
            patch.object(
                policies, "effective_policy", wraps=policies.effective_policy
            ) as policy,
            patch.object(
                policies, "definitions", wraps=policies.definitions
            ) as definitions,
            patch.object(
                policies, "active_groups", wraps=policies.active_groups
            ) as groups,
        ):
            navigation = await (await harness.container.get(Navigation)).get(
                case.admin_id
            )
        assert items(navigation, "entries")
        assert policy.call_count == definitions.call_count == groups.call_count == 1

    run_http_scenario(scenario)


def test_delete_snapshot_over_one_hundred_preserves_later_matches() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        writer = await harness.container.get(RecordWriter)
        selected_count = 101
        for index in range(selected_count):
            await writer.create(ENTITY, {"name": f"Snapshot {index}"})
        root = f"/api/records/{ENTITY}"
        selected = await client.post(
            root + "/selection", headers=case.admin_headers, json={"search": "Snapshot"}
        )
        assert selected.status_code == HTTPStatus.OK, selected.text
        records = [
            {"id": key, "expectedVersion": version} for key, version in selected.json()
        ]
        assert len(records) == selected_count
        late = await writer.create(ENTITY, {"name": "Snapshot late"})
        detail = await client.get(f"{root}/{late.id}", headers=case.admin_headers)
        response = await client.post(
            root + "/delete-many",
            headers=case.admin_headers,
            json={"modelRevision": detail.json()["modelRevision"], "records": records},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        remaining = await client.post(
            root + "/selection", headers=case.admin_headers, json={"search": "Snapshot"}
        )
        assert remaining.json() == [[str(late.id), late.version]]

    run_http_scenario(scenario, timeout=120)


def test_batch_update_rolls_back_and_fences_overlapping_selections() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        definition = document()
        definition["indexes"] = [
            {"key": "nameUnique", "fields": ["name"], "unique": True}
        ]
        await apply(harness, definition)
        rows = [await create(harness, case.admin_id, name) for name in ("One", "Two")]
        root = f"/api/records/{ENTITY}"
        detail = await client.get(f"{root}/{rows[0].id}", headers=case.admin_headers)
        records = [{"id": str(row.id), "expectedVersion": row.version} for row in rows]
        batch: dict[str, object] = {
            "records": records,
            "modelRevision": detail.json()["modelRevision"],
        }

        async def submit(body: dict[str, object]) -> httpx.Response:
            return await client.post(
                root + "/update-many", headers=case.admin_headers, json=body
            )

        denied = await client.post(
            root + "/update-many",
            headers=case.member_headers,
            json=batch | {"values": {"status": "done"}},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        duplicate = await submit(
            batch | {"records": [records[0], records[0]], "values": {"status": "done"}}
        )
        assert duplicate.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        failed = await submit(batch | {"values": {"name": "Duplicate"}})
        assert failed.is_client_error, failed.text
        for row in rows:
            detail = await client.get(f"{root}/{row.id}", headers=case.admin_headers)
            assert detail.json()["version"] == row.version
            assert detail.json()["values"]["name"] == row.values["name"]

        left, right = await asyncio.gather(
            submit(batch | {"values": {"status": "done"}}),
            submit(
                batch
                | {
                    "records": list(reversed(records)),
                    "values": {"status": "in_progress"},
                }
            ),
        )
        assert {left.status_code, right.status_code} == {
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        }
        winner, status = (left, "done") if left.is_success else (right, "in_progress")
        assert winner.json() == {"updated": len(rows)}
        for row in rows:
            detail = await client.get(f"{root}/{row.id}", headers=case.admin_headers)
            assert detail.json()["version"] == row.version + 1
            assert detail.json()["values"]["status"] == status

    run_http_scenario(scenario, timeout=60)


def test_batch_assign_uses_readable_owner_field_and_requires_assign() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        rows = [await create(harness, case.admin_id, name) for name in ("One", "Two")]
        descriptor = f"/api/metadata/objects/{ENTITY}"
        await grant(harness, case, write=True)
        readable = await client.get(descriptor, headers=case.member_headers)
        assert readable.status_code == HTTPStatus.OK
        assert readable.json()["ownerField"] == "owner"
        assert readable.json()["actions"]["assign"] is False
        metadata = await client.get(descriptor, headers=case.admin_headers)
        owner = metadata.json()["ownerField"]
        assert owner == "owner"
        assert metadata.json()["actions"]["assign"] is True
        root = f"/api/records/{ENTITY}"
        body = {
            "records": [
                {"id": str(row.id), "expectedVersion": row.version} for row in rows
            ],
            "modelRevision": metadata.json()["modelRevision"],
            "values": {owner: str(case.member_id)},
        }
        forbidden = await client.post(
            root + "/update-many", headers=case.member_headers, json=body
        )
        assert forbidden.status_code == HTTPStatus.FORBIDDEN, forbidden.text
        assigned = await client.post(
            root + "/update-many", headers=case.admin_headers, json=body
        )
        assert assigned.status_code == HTTPStatus.OK, assigned.text
        assert assigned.json() == {"updated": len(rows)}
        for row in rows:
            detail = await client.get(f"{root}/{row.id}", headers=case.admin_headers)
            relation = await client.post(
                f"/api/relations/{ENTITY}/{owner}/query",
                headers=case.admin_headers,
                json={
                    "anchor": {"objectKey": ENTITY, "recordId": str(row.id)},
                    "direction": "forward",
                    "query": {},
                },
            )
            assert relation.status_code == HTTPStatus.OK, relation.text
            assert [item["id"] for item in relation.json()["items"]] == [
                str(case.member_id)
            ]
            assert detail.json()["version"] == row.version + 1
        await grant(harness, case, denied=(owner,), write=True)
        hidden = await client.get(descriptor, headers=case.member_headers)
        assert hidden.status_code == HTTPStatus.OK
        assert hidden.json()["ownerField"] is None
        assert hidden.json()["schemaRevision"] != readable.json()["schemaRevision"]

    run_http_scenario(scenario, timeout=60)
