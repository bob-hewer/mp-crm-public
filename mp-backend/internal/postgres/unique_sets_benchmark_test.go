package postgres

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// MPCRM_TEST_UNIQUE_SETS=1 go test -count=1 -v -run '^TestUniqueSetMatrix$' ./internal/postgres
// Use a disposable MPCRM_TEST_METADATA_DATABASE_URL. Each case gets a separate
// database. Hold input width constant while varying either key count or width.
func TestUniqueSetMatrix(t *testing.T) {
	if os.Getenv("MPCRM_TEST_UNIQUE_SETS") != "1" {
		t.Skip("set MPCRM_TEST_UNIQUE_SETS=1 to measure uniqueness costs")
	}
	for _, shape := range []struct{ groups, width int }{
		{0, 0}, {2, 2}, {4, 2}, {8, 2},
		{4, 4}, {4, 8}, {8, 8},
	} {
		t.Run(fmt.Sprintf("groups%d/width%d", shape.groups, shape.width), func(t *testing.T) {
			measureUniqueSets(t, shape.groups, shape.width)
		})
	}
}

func measureUniqueSets(t *testing.T, groups, width int) {
	ctx := t.Context()
	const object = "Line"
	fields := map[string]any{}
	keys := make([]string, 20)
	for i := range keys {
		keys[i] = fmt.Sprintf("n%d", i)
		fields[keys[i]] = map[string]string{"type": "integer"}
	}
	sets := make([][]string, groups)
	for i := range sets {
		sets[i] = append([]string{keys[0]}, keys[i+1:i+width]...)
	}
	indexes := metadata.ObjectIndexes{Fields: []metadata.FieldIndex{}, Groups: make([]metadata.IndexGroup, len(sets))}
	for i, set := range sets {
		indexes.Groups[i] = metadata.IndexGroup{ID: fmt.Sprintf("line%d", i), Fields: set, Unique: true}
	}
	raw, err := json.Marshal(map[string]any{"settings": map[string]any{"indexes": indexes}, "fields": fields})
	if err != nil {
		t.Fatal(err)
	}
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Line.json": {Data: raw}})
	cfg := pool.Config()
	counter := new(importQueries)
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	r := (&Service{sessionPool: traced}).Records(repo.snapshot)

	// The document number repeats across 100 lines. Each numbered field
	// repeats across documents. Every key shares the document number so that
	// a single blur touches all groups in this worst-case overlap scenario.
	const pageSize = 100
	row := func(i, offset int) map[string]any {
		v := map[string]any{"name": fmt.Sprintf("Line %d", i), keys[0]: i / pageSize}
		for j, key := range keys[1:] {
			v[key] = 2*((i+j)%pageSize) + offset
		}
		return v
	}
	const samples = 30
	const warmup = 10
	measure := func(label string, prepare func(i int) func() error) {
		t.Helper()
		var timings []time.Duration
		var queries int64
		for i := 0; i < warmup+samples; i++ {
			run := prepare(i)
			counter.n.Store(0)
			start := time.Now()
			err := run()
			elapsed := time.Since(start)
			if err != nil {
				t.Fatal(label, i, err)
			}
			if i >= warmup {
				timings = append(timings, elapsed)
				queries += counter.n.Load()
			}
		}
		slices.Sort(timings)
		t.Logf("groups=%d width=%d %s p50=%s p95=%s sql/op=%.1f", groups, width, label, timings[(samples-1)/2], timings[(samples*95-1)/100], float64(queries)/samples)
	}
	// Time only the record transaction, excluding payload construction and
	// queue management. Use the same scalar import path as a claimed job page.
	measure("insert100", func(i int) func() error {
		page := make([]map[string]any, pageSize)
		for n := range page {
			page[n] = row(i*pageSize+n, 0)
		}
		return func() error {
			return r.run(ctx, p, func(tx *recordTx) error {
				if err := tx.allow(object, "create"); err != nil {
					return err
				}
				if err := tx.allow(object, "read"); err != nil {
					return err
				}
				return tx.importRecords(object, page, 0)
			})
		}
	})
	table := objectTable(object)
	if _, err := pool.Exec(ctx, "ANALYZE "+table); err != nil {
		t.Fatal(err)
	}
	var rows, indexCount, bytes int64
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+table).Scan(&rows); err != nil || rows != (warmup+samples)*pageSize {
		t.Fatal(rows, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*), coalesce(sum(pg_relation_size(indexrelid)),0)::bigint
 FROM pg_index WHERE indrelid=$1::regclass AND indisunique AND indpred IS NOT NULL AND indnkeyatts>1`, table).Scan(&indexCount, &bytes); err != nil || indexCount != int64(groups) {
		t.Fatal(indexCount, err)
	}
	t.Logf("groups=%d width=%d rows=%d indexKiB=%d", groups, width, rows, bytes/1024)
	preview := func(values map[string]any) (records.Node, map[records.Ref]map[string]any) {
		node := records.Node{Object: object, ID: records.NewID(), Values: values}
		selected := map[records.Ref]map[string]any{{Object: object, ID: node.ID}: {keys[0]: node.Values[keys[0]]}}
		return node, selected
	}
	// Exercise each key alone before timing, including the last one.
	// Set all other fields to odd numbers so the other keys remain free.
	saved := row(42, 0)
	for _, set := range sets {
		values := row(42, 1)
		for _, field := range set {
			values[field] = saved[field]
		}
		duplicate, selected := preview(values)
		issues, err := r.PreviewDraft(ctx, p, duplicate, nil, selected)
		if err != nil || len(issues) != 1 || issues[0].Code != "unique" || issues[0].Field != keys[0] {
			t.Fatalf("duplicate %v: %v, issues %v", set, err, issues)
		}
	}
	measure("preview", func(i int) func() error {
		// Visit each existing document once, probing gaps between its keys.
		// The two strides are coprime to the 40 documents and 100 lines.
		v := row((17*i%(warmup+samples))*pageSize+37*i%pageSize, 1)
		node, selected := preview(v)
		return func() error {
			issues, err := r.PreviewDraft(ctx, p, node, nil, selected)
			if len(issues) > 0 {
				return fmt.Errorf("unexpected preview issues: %v", issues)
			}
			return err
		}
	})
}
