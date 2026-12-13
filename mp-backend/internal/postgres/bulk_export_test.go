package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestBulkExportBatchesDetailProjections(t *testing.T) {
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json":     {Data: []byte(`{"fields":{"next":{"type":"relation","settings":{"required":true}}},"relations":{"next":{"targets":["Category"]}}}`)},
		"definition/objects/Category.json": {Data: []byte(`{}`)},
	})
	ctx := t.Context()
	makeRow := func(object, name, next string) records.Row {
		t.Helper()
		values := map[string]any{"name": name}
		if next != "" {
			values["nextId"] = next
		}
		row, err := repo.Create(ctx, p, object, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	target := makeRow("Category", "linked title", "")
	first := makeRow("Note", "first", target.ID)
	second := makeRow("Note", "second", target.ID)
	third := makeRow("Note", "third", target.ID)

	accounts := (&Service{sessionPool: pool}).Accounts()
	invite, err := accounts.IssueInvitation(ctx, p, "exportreader", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := iam.NewRegistration(accounts).Register(ctx, "exportreader", "ordinary fixture password", &invite); err != nil {
		t.Fatal(err)
	}
	subject, _, err := accounts.Credential(ctx, "exportreader")
	if err != nil {
		t.Fatal(err)
	}
	reader := access.Principal{SubjectID: subject}
	role, err := repo.Create(ctx, p, "Role", records.Change{Values: map[string]any{
		"name": "Note reader", "key": "note_reader", "users": []any{map[string]any{"id": subject}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.publishACL(ctx, p, "Note", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name", "next"}},
	}}); err != nil {
		t.Fatal(err)
	}

	cfg := pool.Config()
	counter := new(countRecordQueries)
	cfg.ConnConfig.Tracer = counter
	readPool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer readPool.Close()
	service := bulk.New((&Service{sessionPool: readPool}).Records(repo.snapshot))
	export := func(t *testing.T, actor access.Principal, name any, ids []string) (json.RawMessage, int64, int64) {
		t.Helper()
		payload, err := json.Marshal(map[string]any{"object": "Note", "ids": ids})
		if err != nil {
			t.Fatal(err)
		}
		counter.n.Store(0)
		step, err := service.Export(ctx, jobs.Job{
			ID: records.NewID(), SubjectID: actor.SubjectID, Kind: bulk.ExportKind, Group: bulk.Group, Payload: payload,
		})
		if err != nil || !step.Done || step.Processed != int64(len(ids)) {
			t.Fatal(step, err)
		}
		prepareQueries := counter.n.Load()
		counter.n.Store(0)
		rows, err := service.Result(ctx, actor, step.Result)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, row := range rows {
			got = append(got, row.ID)
			access, hasAccess := row.RelationAccess["next"]
			if !hasAccess || access.CanOpen != (actor.SubjectID == p.SubjectID) {
				t.Fatalf("exported navigation: %+v", row)
			}
			_, hasID := row.Values["nextId"]
			if row.Values["nextName"] != name || hasID != (actor.SubjectID == p.SubjectID) || len(row.Warnings) != 0 {
				t.Fatalf("unexpected linked projection: %+v", row)
			}
		}
		if !slices.Equal(got, ids) {
			t.Fatalf("input order %v, got %v", ids, got)
		}
		return step.Result, prepareQueries, counter.n.Load()
	}

	var visibleManifest json.RawMessage
	for _, test := range []struct {
		actor access.Principal
		label any
		name  string
	}{
		{p, "linked title", "readable target"},
		{reader, "linked title", "label without target access"},
	} {
		t.Run(test.name, func(t *testing.T) {
			export(t, test.actor, test.label, []string{first.ID}) // Warm the relation projection and pool.
			_, prepareOne, resultOne := export(t, test.actor, test.label, []string{first.ID})
			manifest, prepareThree, resultThree := export(t, test.actor, test.label, []string{third.ID, first.ID, second.ID})
			t.Logf("SQL queries for one and three projections: prepare %d and %d, result %d and %d", prepareOne, prepareThree, resultOne, resultThree)
			if prepareThree > prepareOne+1 || resultThree > resultOne+1 {
				t.Errorf("detail projections performed per-record queries: prepare %d → %d, result %d → %d", prepareOne, prepareThree, resultOne, resultThree)
			}
			if test.actor.SubjectID == p.SubjectID {
				visibleManifest = manifest
			}
		})
	}
	if _, err := repo.Update(ctx, p, "Category", target.ID, records.Change{Version: target.Version, Values: map[string]any{"name": "new linked title"}}); err != nil {
		t.Fatal(err)
	}
	if rows, err := service.Result(ctx, p, visibleManifest); len(rows) != 0 || !errors.Is(err, records.ErrConflict) {
		t.Fatalf("served stale linked projections: %v, %v", rows, err)
	}
}
