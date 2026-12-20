package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestRecordBatchSelection(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"}}}`)}})
	create := func(name string) records.Row {
		return fCreate(t, repo, p, "Note", map[string]any{"name": name, "rank": 2})
	}
	a, b, c := create("pick a"), create("pick b"), create("pick c")
	other := create("skip")
	req := records.SelectionRequest{Query: records.Query{Search: "pick", FilterText: "rank > 1"}, Exclude: []string{c.ID}}
	s, err := repo.SelectRecords(ctx, p, "Note", req)
	if err != nil || s.Count != 2 || s.ExpiresAt.IsZero() {
		t.Fatal(s, err)
	}
	later := create("pick late")
	cmd := records.BatchCommand{Action: "update", Mode: "atomic", Token: s.Token, Values: map[string]any{"rank": 4}}
	out, err := repo.ApplyBatch(ctx, p, "Note", cmd)
	if err != nil || out.Processed != 2 || out.State != "succeeded" {
		t.Fatal(out, err)
	}
	for _, row := range []records.Row{a, b, c, other, later} {
		got, e := repo.Get(ctx, p, "Note", row.ID)
		want := int64(2)
		if row.ID == a.ID || row.ID == b.ID {
			want = 4
		}
		if e != nil || got.Values["rank"] != want {
			t.Fatal(got, e)
		}
		h, err := repo.History(ctx, p, records.Ref{Object: "Note", ID: row.ID}, records.HistoryQuery{Action: "update"})
		if err != nil || want == 2 && len(h.Items) != 0 || want == 4 && (len(h.Items) != 1 || h.Items[0].Before["rank"] != int64(2) || h.Items[0].After["rank"] != want) {
			t.Fatal("batch history", h, err)
		}
	}
	if _, e := repo.ApplyBatch(ctx, p, "Note", cmd); e == nil {
		t.Fatal("reused token")
	}
	cmd.Token = ""
	cmd.Items = []records.VersionedID{{ID: c.ID, Version: c.Version}, {ID: b.ID, Version: b.Version}}
	if _, e := repo.ApplyBatch(ctx, p, "Note", cmd); !errors.Is(e, records.ErrVersionConflict) {
		t.Fatal(e)
	}
	if row, e := repo.Get(ctx, p, "Note", c.ID); e != nil || row.Version != c.Version {
		t.Fatal("partial update", e)
	}
	cmd.Items[1] = cmd.Items[0]
	if _, e := repo.ApplyBatch(ctx, p, "Note", cmd); !errors.Is(e, records.ErrInvalid) {
		t.Fatal("duplicate id", e)
	}
	cmd.Items = nil
	snap, e := repo.SelectRecords(ctx, p, "Note", req)
	if e != nil {
		t.Fatal(e)
	}
	cmd.Token = snap.Token
	if _, e = pool.Exec(ctx, "UPDATE "+recordSelections+" SET expires_at=now() WHERE id=$1", cmd.Token); e != nil {
		t.Fatal(e)
	}
	if _, e = repo.ApplyBatch(ctx, p, "Note", cmd); !errors.Is(e, records.ErrNotFound) {
		t.Fatal(e)
	}
}

func TestDeferredUpdateRequiresIndependentJobGrant(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	q, err := repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	q = q.WithCatalog(repo.snapshot)
	human := discussionMember(t, repo, admin, "scheduler")
	role := fCreate(t, repo, admin, "Role", map[string]any{"key": "editor", "name": "Editor",
		"users": []any{map[string]any{"id": human.SubjectID}}})
	scheduler := fCreate(t, repo, admin, "Role", map[string]any{"key": "scheduler", "name": "Scheduler",
		"users": []any{map[string]any{"id": human.SubjectID}}})
	record := fCreate(t, repo, admin, "Note", map[string]any{"name": "before"})
	policy := records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "all"},
	}}
	if err := repo.publishACL(ctx, admin, "Note", policy); err != nil {
		t.Fatal(err)
	}
	cmd := records.BatchCommand{Mode: "chunked", Action: "update", Items: []records.VersionedID{{ID: record.ID, Version: record.Version}},
		Values: map[string]any{"name": "after"}, RunAt: time.Now().UTC().Add(time.Hour)}
	if _, err := repo.ApplyBatch(ctx, human, "Note", cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("record update granted scheduling", err)
	}
	ordinary := cmd
	ordinary.RunAt = time.Time{}
	queued, err := repo.ApplyBatch(ctx, human, "Note", ordinary)
	if err != nil {
		t.Fatal("ordinary queued batch requires scheduling", err)
	}
	if _, err := q.CancelOwnedJob(ctx, queued.JobID, human.SubjectID); err != nil {
		t.Fatal(err)
	}
	repo.publishAdminPolicy(t, "jobs", `{"scheduler":{"create":{}}}`)
	if _, err := repo.ApplyBatch(ctx, human, "Note", cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("an incomplete policy allowed scheduling without view", err)
	}
	repo.publishAdminPolicy(t, "jobs", `{"scheduler":{"read":{},"create":{},"update":{}}}`)
	due := cmd
	due.RunAt = time.Now().UTC().Add(-time.Minute)
	result, err := repo.ApplyBatch(ctx, human, "Note", due)
	if err != nil || !records.ValidID(result.JobID) {
		t.Fatal("delegated deferred update", result, err)
	}
	for _, action := range []string{"read", "update"} {
		if err := q.WithSettingsAccess(ctx, human, action, func(jobs.Administration) error { return nil }); err != nil {
			t.Fatal("job editor lost queue access", action, err)
		}
	}
	if err := q.WithSettingsAccess(ctx, human, "create", func(jobs.Administration) error { return nil }); !errors.Is(err, access.ErrForbidden) {
		t.Fatal("unsupported queue action", err)
	}
	other, err := repo.ApplyBatch(ctx, admin, "Note", cmd)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.BatchStatus(ctx, human, "Note", other.JobID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("job creation exposed another user's job", err)
	}
	if _, err := q.CancelOwnedJob(ctx, other.JobID, human.SubjectID); !errors.Is(err, jobs.ErrNotFound) {
		t.Fatal("job creation permitted cancelling another user's job", err)
	}
	// Revoke scheduling without changing the catalog or the record ACL.
	member := records.Ref{Object: "User", ID: human.SubjectID}
	removed, err := repo.ChangeLink(ctx, admin, "Role", scheduler.ID, "users", member, false, scheduler.Version)
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := q.Claim(ctx, []string{BatchJobKind}, time.Minute)
	if err != nil || ticket.ID != result.JobID {
		t.Fatal(ticket, err)
	}
	if _, err := repo.RunRecordBatch(ctx, ticket); !errors.Is(err, records.ErrForbidden) || !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal("worker ignored revoked scheduling permission", err)
	}
	if _, err := repo.ChangeLink(ctx, admin, "Role", scheduler.ID, "users", member, true, removed.Version); err != nil {
		t.Fatal(err)
	}
	policy.Grants = policy.Grants[:1]
	if err := repo.publishACL(ctx, admin, "Note", policy); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ApplyBatch(ctx, human, "Note", cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("job creation bypassed the record ACL", err)
	}
}

func TestBatchPermissionsAndJob(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"}}}`)}})
	db := &Service{sessionPool: pool}
	q, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	key, e := db.Accounts().IssueRecordKey(ctx, p, "test", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if e != nil {
		t.Fatal(e)
	}
	actor, e := db.Accounts().AuthenticateKey(ctx, key.Token)
	if e != nil {
		t.Fatal(e)
	}
	role := fCreate(t, repo, p, "Role", map[string]any{"name": "User", "key": "pick", "users": []any{map[string]any{"id": actor.SubjectID}}})
	policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "create", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "own"}}}
	if err = repo.publishACL(ctx, p, "Note", policy); err != nil {
		t.Fatal(err)
	}
	own := fCreate(t, repo, actor, "Note", map[string]any{"name": "own"})
	other := fCreate(t, repo, p, "Note", map[string]any{"name": "other"})
	start := time.Now().UTC().Truncate(time.Microsecond).Add(time.Hour)
	timed := records.BatchCommand{Mode: "chunked", Action: "update", Items: []records.VersionedID{{ID: other.ID, Version: other.Version}},
		Values: map[string]any{"rank": 6}, RunAt: start}
	queued, e := repo.ApplyBatch(ctx, p, "Note", timed)
	if e != nil {
		t.Fatal(e)
	}
	list := *q
	list.adminSubject = p.SubjectID
	runs, e := list.ListJobs(ctx, jobs.Filter{Group: "bulk"})
	if e != nil || len(runs) != 1 || runs[0].ID != queued.JobID || runs[0].RunAt == nil || !start.Equal(*runs[0].RunAt) || !runs[0].CanCancel {
		t.Fatal(runs, e)
	}
	list.adminSubject = actor.SubjectID
	if runs, e := list.ListJobs(ctx, jobs.Filter{Group: "bulk"}); e != nil || len(runs) != 1 || runs[0].CanCancel {
		t.Fatal("foreign run advertised cancellation", runs, e)
	}
	if _, e := q.Claim(ctx, []string{BatchJobKind}, time.Minute); !errors.Is(e, jobs.ErrEmpty) {
		t.Fatal("deferred update was already eligible", e)
	}
	if _, e := repo.Update(ctx, p, "Note", other.ID, records.Change{Version: other.Version, Values: map[string]any{"rank": 1}}); e != nil {
		t.Fatal(e)
	}
	if _, e := pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE id=$1", queued.JobID); e != nil {
		t.Fatal(e)
	}
	ticket, e := q.Claim(ctx, []string{BatchJobKind}, time.Minute)
	if e != nil || ticket.ID != queued.JobID {
		t.Fatal(ticket, e)
	}
	if _, e := repo.RunRecordBatch(ctx, ticket); !errors.Is(e, records.ErrVersionConflict) {
		t.Fatal("deferred update overwrote a newer version", e)
	}
	if e := q.Fail(ctx, ticket, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); e != nil {
		t.Fatal(e)
	}
	caps, err := repo.Capabilities(ctx, actor, "Note", []string{own.ID, other.ID}, false)
	if err != nil || len(caps.Items) != 2 {
		t.Fatal(caps, err)
	}
	for _, row := range caps.Items {
		if slices.Contains(row.Actions, "update") != (row.ID == own.ID) {
			t.Fatal(row)
		}
	}
	restricted := actor
	restricted.KeyScopes = []string{iam.RecordReadScope}
	catalog, e := repo.ObjectCatalog(ctx, restricted)
	if e != nil {
		t.Fatal(e)
	}
	for _, item := range catalog.Items {
		if !slices.Equal(item.Actions, []string{"read"}) {
			t.Fatal(item)
		}
	}
	req := records.SelectionRequest{Query: records.Query{Search: "own"}}
	sel, e := repo.SelectRecords(ctx, actor, "Note", req)
	if e != nil {
		t.Fatal(e)
	}
	cmd := records.BatchCommand{Mode: "atomic", Action: "update", Token: sel.Token, Values: map[string]any{"rank": 5}}
	if _, e = repo.ApplyBatch(ctx, p, "Note", cmd); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("another user", e)
	}
	if _, e = repo.ApplyBatch(ctx, restricted, "Note", cmd); !errors.Is(e, records.ErrForbidden) {
		t.Fatal("scope", e)
	}
	cmd.Mode = "chunked"
	out, e := repo.ApplyBatch(ctx, actor, "Note", cmd)
	if e != nil || !records.ValidID(out.JobID) {
		t.Fatal(out, e)
	}
	if _, e = repo.BatchStatus(ctx, p, "Note", out.JobID); !errors.Is(e, records.ErrNotFound) {
		t.Fatal("job privacy", e)
	}
	if runs, e := list.ListJobs(ctx, jobs.Filter{Group: "bulk", State: "queued"}); e != nil || len(runs) != 1 || runs[0].ID != out.JobID || runs[0].CanCancel {
		t.Fatal("integration batch advertised browser cancellation", runs, e)
	}
	if _, e := q.CancelOwnedJob(ctx, out.JobID, actor.SubjectID); !errors.Is(e, jobs.ErrNotFound) {
		t.Fatal("browser canceled integration batch", e)
	}
	if e = db.Accounts().RevokeRecordKey(ctx, p, actor.KeyID); e != nil {
		t.Fatal(e)
	}
	j, e := q.Claim(ctx, []string{BatchJobKind}, time.Minute)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = repo.RunRecordBatch(ctx, j); !errors.Is(e, jobs.ErrPermanent) {
		t.Fatal("revoked", e)
	}
	if e = q.Fail(ctx, j, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); e != nil {
		t.Fatal(e)
	}
	for i := range 201 {
		fCreate(t, repo, p, "Note", map[string]any{"name": fmt.Sprintf("bulk%d", i)})
	}
	sel, e = repo.SelectRecords(ctx, p, "Note", records.SelectionRequest{Query: records.Query{Search: "bulk"}})
	if e != nil || sel.Count != 201 {
		t.Fatal(sel, e)
	}
	cmd.Token = sel.Token
	cmd.Mode = "atomic"
	if _, e = repo.ApplyBatch(ctx, p, "Note", cmd); !errors.Is(e, records.ErrInvalid) {
		t.Fatal("oversized atomic", e)
	}
	cmd.Mode = "chunked"
	out, e = repo.ApplyBatch(ctx, p, "Note", cmd)
	if e != nil {
		t.Fatal(e)
	}
	var checked []int
	worker := repo.WithGraphRules(records.GraphRules{BeforeSave: func(_ context.Context, _ iam.Principal, g *records.Graph) error {
		checked = append(checked, len(g.Records()))
		return nil
	}})
	for _, n := range []int64{200, 201} {
		j, e = q.Claim(ctx, []string{BatchJobKind}, time.Minute)
		if e != nil || j.ID != out.JobID {
			t.Fatal(j, e)
		}
		step, e := worker.RunRecordBatch(ctx, j)
		if e != nil || !step.Committed || step.Done != (n == 201) {
			t.Fatal(step, e)
		}
		if _, e = worker.RunRecordBatch(ctx, j); !errors.Is(e, jobs.ErrLeaseLost) {
			t.Fatal("duplicate lease", e)
		}
		report, e := repo.BatchStatus(ctx, p, "Note", out.JobID)
		if e != nil || report.Processed != n || report.Total != 201 || n == 201 && report.State != "succeeded" {
			t.Fatal(report, e)
		}
	}
	if !slices.Equal(checked, []int{200, 1}) {
		t.Fatalf("save hooks did not see each full page: %v", checked)
	}
	result, e := repo.Query(ctx, p, "Note", records.Query{CountOnly: true, FilterText: "rank = 5"})
	if e != nil || result.Total == nil || *result.Total != 201 {
		t.Fatal(result, e)
	}
}

func TestBatchPageConflictAndTrashSelection(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"}}}`)}})
	q, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var items []records.VersionedID
	for i := range 201 {
		row := fCreate(t, repo, p, "Note", map[string]any{"name": fmt.Sprintf("job%d", i)})
		items = append(items, records.VersionedID{ID: row.ID, Version: row.Version})
	}
	cmd := records.BatchCommand{Mode: "chunked", Action: "archive", Items: items}
	if _, err := repo.ApplyBatch(ctx, p, "Note", cmd); !errors.Is(err, records.ErrInvalid) {
		t.Fatalf("new oversized command was accepted: %v", err)
	}
	// A job committed before the new request limit may still have 201
	// explicit roots. Finish the first page and check the next version.
	run := records.BatchResult{Total: int64(len(items))}
	err = repo.runMutation(ctx, p, "Note", func(tx *recordTx) error {
		return tx.queueBatch("Note", cmd, &run)
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := func() jobs.Job {
		t.Helper()
		j, err := q.Claim(ctx, []string{BatchJobKind}, time.Minute)
		if err != nil || j.ID != run.JobID {
			t.Fatal(j, err)
		}
		return j
	}
	if step, err := repo.RunRecordBatch(ctx, claim()); err != nil || step.Processed != 200 || step.Done {
		t.Fatal(step, err)
	}
	if _, err := repo.ApplyBatch(ctx, p, "Note", records.BatchCommand{Mode: "atomic", Action: "update", Items: items[200:], Values: map[string]any{"rank": 7}}); err != nil {
		t.Fatal(err)
	}
	j := claim()
	if _, err := repo.RunRecordBatch(ctx, j); !errors.Is(err, jobs.ErrPermanent) || !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if err := q.Fail(ctx, j, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
		t.Fatal(err)
	}
	status, err := repo.BatchStatus(ctx, p, "Note", run.JobID)
	if err != nil || status.Processed != 200 || status.Total != 201 || status.State != "failed" || status.Failure == "" {
		t.Fatal(status, err)
	}
	for _, action := range []string{"restore", "purge"} {
		req := records.SelectionRequest{Trash: true}
		if action == "restore" {
			req.Exclude = []string{items[0].ID}
		}
		sel, err := repo.SelectRecords(ctx, p, "Note", req)
		if err != nil || action == "restore" && sel.Count != 199 || action == "purge" && sel.Count != 1 {
			t.Fatal(sel, err)
		}
		out, err := repo.ApplyBatch(ctx, p, "Note", records.BatchCommand{Mode: "atomic", Action: action, Token: sel.Token, Confirm: action == "purge"})
		if err != nil || out.Processed != sel.Count {
			t.Fatal(out, err)
		}
	}
	if _, err := repo.GetTrash(ctx, p, "Note", items[0].ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, p, "Note", items[200].ID)
	if err != nil || row.Values["rank"] != int64(7) {
		t.Fatal(row, err)
	}
}
