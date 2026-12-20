package postgres

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Count statements inside SendBatch as well as direct calls. Sending
// one batch per row would otherwise look like a constant amount of work.
type importQueries struct {
	countRecordQueries
}

func (c *importQueries) TraceBatchStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceBatchStartData) context.Context {
	c.n.Add(int64(d.Batch.Len()))
	return ctx
}
func (*importQueries) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}
func (*importQueries) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData)     {}

func TestBulkImportBatchesIndependentRows(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"prefix":{"type":"short_text","settings":{"defaultValue":"Row","required":true}},"caption":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{prefix} {name}"}}}}}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	cfg := pool.Config()
	counter := new(importQueries)
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	service := bulk.New((&Service{sessionPool: traced}).Records(repo.snapshot))
	var pageCalls int64
	var cursor int64
	for _, n := range []int{1, 10, 100, 200} {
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
		changes, err := repo.Changes(ctx, p, records.Ref{Object: "Note"}, cursor, records.MaxRequestRecords)
		if err != nil || len(changes.Items) != n || changes.More {
			t.Fatalf("import of %d rows published %d changes: %v", n, len(changes.Items), err)
		}
		cursor = changes.Cursor
		history, err := repo.History(ctx, p, records.Ref{Object: "Note", ID: changes.Items[0].ID}, records.HistoryQuery{})
		if err != nil || len(history.Items) != 1 || history.Items[0].Action != "create" || history.Items[0].After["prefix"] != "Row" || history.Items[0].After["caption"] != "Row "+history.Items[0].After["name"].(string) {
			t.Fatal("incomplete imported history", history, err)
		}
		var missing int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+objectTable("Note")+" WHERE "+attr("caption")+" IS DISTINCT FROM ('Row ' || "+attr("name")+")").Scan(&missing); err != nil || missing != 0 {
			t.Fatal(missing, err)
		}
		t.Logf("%d rows: %d queries", n, calls)
		if n == 10 {
			pageCalls = calls
		}
		if n > 10 && calls > pageCalls {
			t.Errorf("statement count grew with independent rows: %d vs %d", calls, pageCalls)
		}
	}
}

func TestLocaleChoicesDoNotRestrictImportsOrWorkflowWrites(t *testing.T) {
	ctx := t.Context()
	repo, pool, actor := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
		"fields":{"cost":{"type":"currency","settings":{"defaultCurrency":"USD"}},"mobile":{"type":"phone","settings":{"defaultCountry":"RU"}}}
	}`)}})
	db := &Service{sessionPool: pool}
	_, err := db.Accounts().SaveDefaults(ctx, actor, preferences.Workspace, preferences.Defaults{
		FormatVersion: 1, Values: preferences.Values{
			"availableCountries": json.RawMessage(`["RU"]`), "defaultCountry": json.RawMessage(`"RU"`),
			"availableCurrencies": json.RawMessage(`["USD","EUR"]`), "defaultCurrency": json.RawMessage(`"EUR"`),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, err = queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: actor.SubjectID,
		Payload: json.RawMessage(`{"object":"Note","rows":[{"values":{"name":"Imported","costValue":"8.25","costCurrency":"KZT","mobile":"+77771234567"}}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	runImportStep(t, queue, bulk.New(repo))
	f := workflowFixture{t, repo, pool, actor, queue}
	rows := f.rows()
	if len(rows) != 1 || rows[0].Values["costCurrency"] != "KZT" || rows[0].Values["costValue"] != "8.25" {
		t.Fatal("import did not preserve the amount and code", rows)
	}
	if rows[0].Values["mobile"] != "+77771234567" {
		t.Fatal("import did not preserve the international phone number", rows)
	}
	f.publish("adjust", `{"label":"Adjust","object":"Note","scope":"record","placements":["button"],"start":"change",
		"nodes":{"change":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.id"},
		"version":{"ref":"context.version"},"values":{"costValue":{"literal":"9.75"},"costCurrency":{"literal":"RUB"},"mobile":{"literal":"+33123456789"}}}]}}}`)
	run, err := f.StartWorkflow(ctx, actor, "adjust", "run", workflows.Input{ID: rows[0].ID}, "currency-adjust")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	rows = f.rows()
	if f.run(run.ID).Status != "completed" || len(rows) != 1 || rows[0].Values["costCurrency"] != "RUB" || rows[0].Values["costValue"] != "9.75" {
		t.Fatal("workflow did not set a new amount and code", f.run(run.ID), rows)
	}
	if rows[0].Values["mobile"] != "+33123456789" {
		t.Fatal("workflow did not set a new international phone number", rows)
	}
}

func TestBulkImportReportsFirstDuplicateAcrossPages(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true}]}},"fields":{"code":{"type":"short_text"},"quantity":{"type":"integer"}}}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var committed []records.Ref
	repo = repo.WithGraphRules(records.GraphRules{Committed: func(_ access.Principal, ref records.Ref) { committed = append(committed, ref) }})
	service := bulk.New(repo)
	payload := json.RawMessage(`{"object":"Note","batchSize":3,"rows":[
		{"values":{"name":"first","code":"a","quantity":11}},
		{"values":{"name":"second","code":"b"}},
		{"values":{"name":"third","code":"c","quantity":33}},
		{"values":{"name":"fourth","code":"d"}},
		{"values":{"name":"fifth","code":"d"}},
		{"values":{"name":"sixth","code":"a"}}
	]}`)
	j, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: payload})
	if err != nil {
		t.Fatal(err)
	}
	runImportStep(t, queue, service)
	runImportStep(t, queue, service)
	got, err := queue.GetOwnedJob(ctx, j.ID, p.SubjectID)
	if err != nil || got.State != "failed" || got.Processed != 3 || got.RowFailure == nil || got.RowFailure.Row != 5 {
		t.Fatal(got, err)
	}
	if issues := got.RowFailure.Issues; len(issues) != 1 || issues[0].Field != "code" || issues[0].Code != "unique" || issues[0].ID != "" {
		t.Fatal(issues)
	}
	page, err := repo.List(ctx, p, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(page) != 3 || len(committed) != 3 {
		t.Fatal(page, committed, err)
	}
	for i, ref := range committed {
		row, err := repo.Get(ctx, p, ref.Object, ref.ID)
		if err != nil || row.Version != 1 || row.Values["name"] != []string{"first", "second", "third"}[i] || row.Values["quantity"] != []any{int64(11), nil, int64(33)}[i] {
			t.Fatal(row, err)
		}
	}
}

func TestBulkImportChecksRequiredLinksAfterRules(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json":  {Data: []byte(`{"fields":{"topic":{"type":"relation","settings":{"required":true}}},"relations":{"topic":{"targets":["Topic"]}}}`)},
		"definition/objects/Topic.json": {Data: []byte(`{}`)},
	})
	topic := fCreate(t, repo, p, "Topic", map[string]any{"name": "imported"})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	run := func(r *RecordRepository) jobs.Job {
		t.Helper()
		j, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: json.RawMessage(`{"object":"Note","rows":[{"values":{"name":"first"}},{"values":{"name":"second"}}]}`)})
		if err != nil {
			t.Fatal(err)
		}
		runImportStep(t, queue, bulk.New(r))
		got, err := queue.GetOwnedJob(ctx, j.ID, p.SubjectID)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := run(repo); got.State != "failed" || got.Processed != 0 || got.RowFailure == nil || got.RowFailure.Row != 1 {
		t.Fatal(got)
	}
	calls := 0
	withRule := repo.WithGraphRules(records.GraphRules{BeforeSave: func(_ context.Context, _ access.Principal, g *records.Graph) error {
		calls++
		return g.SetLinks(g.Root().Ref(), "topic", records.Ref{Object: "Topic", ID: topic.ID})
	}})
	if got := run(withRule); got.State != "succeeded" || got.Processed != 2 || calls != 2 {
		t.Fatal(got, calls)
	}
	page, err := repo.List(ctx, p, "Note", records.ListOptions{Limit: 100})
	if err != nil || len(page) != 2 {
		t.Fatal(page, err)
	}
	for _, row := range page {
		if row.Values["topicId"] != topic.ID {
			t.Fatal(row)
		}
	}
}

func TestBulkImportChecksDynamicRulesBeforeCommit(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"closed":{"type":"boolean"},"reason":{"type":"short_text","settings":{"rules":{"required":[{"field":"closed","op":"eq","value":true}]}}}}}`)}})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	payload := json.RawMessage(`{"object":"Note","rows":[{"values":{"name":"first","closed":false}},{"values":{"name":"second","closed":true}}]}`)
	j, err := queue.Enqueue(ctx, jobs.Request{Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: p.SubjectID, Payload: payload})
	if err != nil {
		t.Fatal(err)
	}
	runImportStep(t, queue, bulk.New(repo))
	got, err := queue.GetOwnedJob(ctx, j.ID, p.SubjectID)
	if err != nil || got.State != "failed" || got.Processed != 0 || got.RowFailure == nil || got.RowFailure.Row != 2 {
		t.Fatal(got, err)
	}
	if page, err := repo.List(ctx, p, "Note", records.ListOptions{Limit: 100}); err != nil || len(page) != 0 {
		t.Fatal(page, err)
	}
}
