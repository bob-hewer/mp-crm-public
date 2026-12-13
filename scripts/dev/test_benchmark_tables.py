"""Checks for the local table benchmark. These tests need no running services."""

import tempfile
import unittest
from pathlib import Path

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

    def test_invalid_load_steps_fail_before_startup(self):
        for value in ("0,1,2,3,4", "1,3,2,4,8", "1,1,2,3,4", "1,2,3,4", "1,2,3,4,99999"):
            with self.assertRaises(ValueError):
                bench.levels(value)


if __name__ == "__main__":
    unittest.main()
