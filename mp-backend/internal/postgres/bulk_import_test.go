package postgres

import (
	"encoding/json"
	"fmt"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
)

func TestBulkImportSkipsUnusedProjections(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	cfg := pool.Config()
	counter := new(countRecordQueries)
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	service := bulk.New((&Service{sessionPool: traced}).Records(repo.snapshot))
	var first int64
	for _, n := range []int{1, 10, 100} {
		rows := make([]map[string]any, n)
		for i := range rows {
			rows[i] = map[string]any{"values": map[string]any{"name": fmt.Sprintf("note %d-%d", n, i)}}
		}
		payload, err := json.Marshal(map[string]any{"object": "Note", "batchSize": n, "rows": rows})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: payload}); err != nil {
			t.Fatal(err)
		}
		j, err := queue.Claim(ctx, []string{bulk.ImportKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		counter.n.Store(0)
		step, err := service.Import(ctx, j)
		if err != nil || !step.Committed || !step.Done || step.Processed != int64(n) {
			t.Fatal(step, err)
		}
		calls := counter.n.Load()
		t.Logf("%d rows: %d queries", n, calls)
		if n == 1 {
			first = calls
		}
		if calls > first+int64(n-1) {
			t.Errorf("additional rows triggered readback: %d vs %d queries", calls, first)
		}
	}
}
