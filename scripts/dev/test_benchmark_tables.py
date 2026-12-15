"""Checks for the local table benchmark. These tests need no running services."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

import benchmark_tables as bench


class TableBenchmarkTest(unittest.TestCase):
    def test_errors_cannot_inflate_throughput_or_bias_percentiles(self):
        result = bench.response_stats(list(range(20, 0, -1)), {"503": 2}, 2)
        self.assertEqual(result["requests"], 22)
        self.assertEqual(result["ok_rps"], 10)
        self.assertEqual(result["p50_ms"], 10)
        self.assertEqual(result["p95_ms"], 19)
        self.assertEqual(result["p99_ms"], 20)
        self.assertEqual(result["errors"], {"503": 2})
        failed = bench.response_stats([], {"timeout": 1}, 2)
        self.assertIsNone(failed["p95_ms"])
        self.assertEqual(failed["ok_rps"], 0)

    def test_working_set_excludes_only_inactive_file_pages(self):
        with tempfile.TemporaryDirectory() as tmp:
            group = Path(tmp)
            (group / "cpu.stat").write_text("usage_usec 1200\nsystem_usec 700\n")
            (group / "memory.current").write_text("10000")
            (group / "memory.stat").write_text("file 8000\ninactive_file 6000\n")
            self.assertEqual(bench.sample_resources({"db": group}), {"db": (1200, 4000)})

    def test_response_checks_reject_missing_and_extra_fields(self):
        narrow = {"name", "buyerId", "buyerName", "teams", "label", "amount", "teamCount",
                  "rank", "reference", "quantity", "contacts"}
        self.assertEqual(bench.expected_keys(10), narrow)
        wide = bench.expected_keys(100)
        self.assertEqual(len(wide), 119)
        self.assertTrue({"partner3Id", "partner3Name", "metric25"} <= wide)

    def test_simultaneous_peak_excludes_unrelated_peaks(self):
        # Each pair is cumulative CPU microseconds and working-set bytes.
        mib = 1024**2
        readings = [
            {"db": (0, 7*mib), "server": (100, mib)},
            {"db": (500000, 2*mib), "server": (3000100, 9*mib)},
        ]
        stats = bench.resource_stats(readings, 2)
        self.assertEqual(stats["total"]["peak_mib"], 11)
        self.assertEqual(stats["total"]["cores"], 1.75)
        self.assertEqual(stats["server"]["cores"], 1.5)
        self.assertEqual(stats["db"]["mean_mib"], 4.5)

    def test_projection_preserves_relations_and_computed_columns(self):
        schema = bench.objects()["BenchOrder"]
        for width, count in [(10, 2), (100, 20)]:
            query = bench.query(width, 0)
            fields = query["fields"]
            self.assertEqual(len(set(fields)), width)
            types = [schema["fields"][key]["type"] for key in fields]
            self.assertEqual(sum(t.startswith("relation") for t in types), count)
            for kind in ("expression", "lookup", "rollup"):
                self.assertIn(kind, types)
            self.assertEqual(query["relatedFields"], ["buyer.phone", "buyer.office.city"])

    def test_table_reports_failures_even_when_no_page_returned(self):
        row = {"stage": "high", "fields": 100, "clients": 24,
               "resources": {"total": {"cores": 2.75, "peak_mib": 512.3}},
               **bench.response_stats([], {"503": 4, "TimeoutError": 1}, 2)}
        cells = bench.summary_row(row).split()
        self.assertEqual(cells, ["100", "high", "24", "0.0", "-", "-", "-", "2.75", "512.3", "5"])

    def test_mixed_profiles_use_the_same_requests_with_different_grants(self):
        tables = bench.objects(mixed=True)
        for name, width in (("BenchClient", 10), ("BenchInvoice", 30), ("BenchOrder", 100)):
            spec = tables[name]
            self.assertEqual(len(spec["fields"]), width)
            self.assertTrue(spec["fields"]["reference"]["settings"]["protected"])
            self.assertEqual(len(spec["relations"]), width // 5)
            grants = bench.grants({"team": "red", "audit": "blue", "full": "gold"}, spec)
            self.assertEqual([(g["roleId"], g["action"], g["scope"]) for g in grants], [
                ("red", "read", "group"), ("blue", "read", "all"),
                ("gold", "read", "all"), ("gold", "protected_fields", "all"),
            ])
            self.assertNotIn("fields", bench.query(width, 0, mixed=True))

    def test_write_grants_are_limited_to_the_benchmarked_fields(self):
        roles = {"team": "red", "audit": "blue", "full": "gold"}
        table = bench.objects(mixed=True)["BenchClient"]
        grants = bench.grants(roles, table, writes=True)
        self.assertEqual([(g["roleId"], g["scope"], g["fields"]) for g in grants if g["action"] == "update"], [
            ("red", "group", ["rank"]), ("blue", "all", ["rank"]), ("gold", "all", ["rank", "reference"]),
        ])
        self.assertFalse(any(g["action"] == "update" for g in bench.grants(roles, writes=True)))

    def test_writers_never_share_their_timed_rows(self):
        rows = [{"id": str(i), "version": 1, "values": {"rank": i, "teams": [] if i % 10 == 0 else ["sales"]}}
                for i in range(bench.PAGE)]
        profiles = [bench.PROFILES[i % 3] for i in range(128)]
        common, targets = bench.allocate_targets("BenchOrder", rows, profiles)
        self.assertEqual(len(targets), 128)
        self.assertEqual(len({target.path for target in [common, *targets]}), 129)
        self.assertTrue(common.values["teams"])
        self.assertTrue(all(t.values["teams"] for t, p in zip(targets, profiles) if p == "team"))
        self.assertTrue(any(not t.values["teams"] for t in targets))

    def test_patch_checks_permissions_version_and_calculation_before_advancing(self):
        target = bench.WriteTarget("BenchOrder", "a", 9, {"rank": 4, "amount": "8", "reference": "private"})
        patch = target.patch("team")
        self.assertEqual(patch, {"version": 9, "values": {"rank": 5}})
        ok = {"id": "a", "version": 10, "values": {"rank": 5, "amount": "10"}}
        for invalid in [dict(ok, version=9), dict(ok, version=11), dict(ok, id="b"),
                        dict(ok, values={"rank": 5, "amount": "8"}),
                        dict(ok, values={**ok["values"], "reference": "private"})]:
            with self.assertRaises(ValueError):
                target.verify(invalid, "team", patch)
            self.assertEqual(target.patch("team"), patch)
        target.verify(ok, "team", patch)
        self.assertEqual(target.version, 10)
        self.assertIn("reference", target.patch("full")["values"])
        target.verify(dict(ok, values={**ok["values"], "reference": "private"}), "full")

    def test_rolled_back_write_counts_as_error_without_reducing_load(self):
        browser = Mock(profile="audit")
        browser.exchange.side_effect = [
            (Mock(status=409), b'{"error":"record_conflict"}'),
            (Mock(status=200), b'{"id":"b","version":2,"values":{"rank":3,"amount":"6"}}'),
            TimeoutError(),
        ]
        targets = [bench.WriteTarget("BenchOrder", key, 1, {"rank": 2, "amount": "4", "reference": "x"})
                   for key in ("a", "b")]
        results = bench.run_client(browser, targets, 0, Mock(), [float("inf")])
        samples = results["BenchOrder", "audit"]
        self.assertEqual(samples.errors, {"409 record_conflict": 1, "TimeoutError": 1})
        self.assertEqual(len(samples.latencies), 1)
        self.assertEqual([target.version for target in targets], [1, 2])
        attempts = [call.args for call in browser.exchange.call_args_list]
        self.assertEqual([path for _, path, _ in attempts], [targets[i].path for i in (0, 1, 0)])
        self.assertTrue(all(method == "PATCH" and json.loads(data)["version"] == 1 for method, _, data in attempts))

    def test_shared_update_needs_one_winner_and_version_conflicts(self):
        def verify(outcomes):
            target = bench.WriteTarget("BenchOrder", "a", 1, {"rank": 1, "amount": "2", "reference": "hidden"})
            bench.verify_conflicts(target, outcomes)
            self.assertEqual(target.version, 2)

        updated = {"id": "a", "version": 2, "values": {"rank": 2, "amount": "4"}}
        success = ("team", {"version": 1, "values": {"rank": 2}}, 200, updated)
        stale = ("audit", {"version": 1, "values": {"rank": 3}}, 409,
                 {"error": "record_version_conflict", "current": updated})
        verify([success, stale])
        for outcomes in [[success, success], [stale, stale], [success, (*stale[:2], 503, {})],
                         [success, (*stale[:3], {"error": "record_conflict"})],
                         [success, (*stale[:3], {**stale[3], "current": dict(updated, version=1)})]]:
            with self.assertRaises(ValueError):
                verify(outcomes)

    def test_slow_or_failing_role_is_visible_in_breakdown(self):
        results = {
            ("BenchClient", "full"): bench.Samples([2, 4], {}, 1000),
            ("BenchClient", "team"): bench.Samples([12], {"503": 1}, 400),
        }
        total = bench.request_report(results, 2)
        self.assertEqual(total["requests"], 4)
        self.assertEqual(total["ok_rps"], 1.5)
        self.assertEqual(total["p95_ms"], 12)
        self.assertEqual(total["errors"], {"503": 1})
        team = next(row for row in total["breakdown"] if row["role"] == "team")
        self.assertEqual(team["object"], "BenchClient")
        self.assertEqual(team["mean_bytes"], 400)
        self.assertEqual(team["ok_rps"], 0.5)
        self.assertEqual(team["errors"], {"503": 1})

    def test_mixed_result_requires_every_object_and_role_in_each_stage(self):
        rows = [{"object": name, "role": role, "p95_ms": 42.5}
                for name in ("BenchOrder", "BenchInvoice", "BenchClient")
                for role in ("team", "audit", "full")]
        sample = {"stage": "low", "breakdown": rows}
        table = bench.mixed_latencies([sample])
        self.assertEqual(len(table), 10)
        self.assertIn("BenchOrder", table[-1])
        self.assertIn("42.5", table[-1])
        rows.pop()
        with self.assertRaises(ValueError):
            bench.mixed_latencies([sample])

    def test_invalid_load_steps_fail_before_startup(self):
        for value in ("0,1,2,3,4", "1,3,2,4,8", "1,1,2,3,4", "1,2,3,4", "1,2,3,4,99999"):
            with self.assertRaises(ValueError):
                bench.levels(value)


if __name__ == "__main__":
    unittest.main()
