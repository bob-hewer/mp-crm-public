package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
)

type replayHTTP struct {
	handler recordhttp.Handler
	actor   iam.Principal
}

func (h replayHTTP) execute(t *testing.T, method, path, body, key string, prefer ...string) (int, string, error) {
	t.Helper()
	r := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	for _, value := range prefer {
		r.Header.Add("Prefer", value)
	}
	route, ok := recordhttp.Match(r.URL.Path)
	if !ok {
		t.Fatalf("invalid test path %q", path)
	}
	w := httptest.NewRecorder()
	result, err := h.handler.Execute(w, r, h.actor, route)
	if method == "PATCH" && err == nil && result.Status == 204 && w.Header().Get("Preference-Applied") != "return=minimal" {
		t.Fatal("unmarked minimal receipt")
	}
	if len(prefer) > 0 && method == "DELETE" && err == nil && result.Status == 200 && w.Header().Get("Preference-Applied") != "return=representation" {
		t.Fatal("missing confirmation on unlink")
	}
	if err != nil {
		return 0, "", err
	}
	if result.Body == nil {
		return result.Status, "", nil
	}
	raw, err := json.Marshal(result.Body)
	return result.Status, string(raw), err
}

func TestMaintenanceCompactsOnlyRevokedResponseBodies(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	ctx := t.Context()
	h := replayHTTP{recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}, p}
	const body = `{"values":{"name":"first"}}`
	post := func(key string) (string, error) {
		_, result, err := h.execute(t, "POST", "/records/Note", body, key)
		return result, err
	}
	if _, err := post("old"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+accountRegistration+" SET acl_revision=acl_revision+1 WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	current, err := post("current")
	if err != nil {
		t.Fatal(err)
	}
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err = queue.EnsureRecordMaintenance(ctx); err != nil {
			t.Fatal(err)
		}
	}
	j := jobs.Job{Group: bulk.Group, Kind: ReplayCleanupKind, ScheduleID: replayCleanupSchedule}
	unauthorized := j
	unauthorized.SubjectID = p.SubjectID
	if _, err = repo.RunReplayCleanup(ctx, unauthorized); !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal(err)
	}
	for _, want := range []int64{1, 0} {
		step, err := repo.RunReplayCleanup(ctx, j)
		if err != nil || !step.Done || step.Processed != want {
			t.Fatal(step, err)
		}
	}
	if _, err = post("old"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("old key executed again", err)
	}
	if got, err := post("current"); err != nil || got != current {
		t.Fatal("current receipt lost", err)
	}
}
func TestRecordReplayPersistsCanonicalGraphResultAndDelete(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"next":{"type":"relation"}},"relations":{"next":{"targets":["Note"]}}}`)}})
	h := replayHTTP{recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}, p}
	root := "/records/Note"
	call := func(method, path, body, key string, want int) string {
		t.Helper()
		status, result, err := h.execute(t, method, path, body, key)
		if err != nil || status != want {
			t.Fatalf("%s %s => %d (%v)", method, path, status, err)
		}
		return result
	}
	child := records.NewID()
	input := `{"values":{"name":"first","nextId":"` + child + `"},"related":[{"object":"Note","id":"` + child + `","values":{"name":"linked"}}]}`
	first := call("POST", root, input, "graph-1", 201)
	var row records.Row
	if err := json.Unmarshal([]byte(first), &row); err != nil || row.Values["nextName"] != "linked" {
		t.Fatal(row, err)
	}
	// Simulate a lost response and a fresh process. The version and values in
	// the receipt must remain those acknowledged by the original transaction.
	h.handler.Repository = (&Service{sessionPool: pool}).Records(repo.snapshot)
	call("PATCH", root+"/"+row.ID, `{"values":{"name":"edited"},"version":1}`, "patch-1", 200)
	if got := call("POST", root, strings.Replace(input, `"nextId":`, `  "nextId"  :  `, 1), "graph-1", 201); got != first {
		t.Fatalf("replay changed: %s vs %s", got, first)
	}
	if _, _, err := h.execute(t, "POST", root, input, "patch-1"); !errors.Is(err, records.ErrConflict) {
		t.Fatal("key rebound across operations", err)
	}
	path := root + "/" + row.ID + "?version=2"
	call("DELETE", path, "", "delete-1", 204)
	if got := call("DELETE", path, "", "delete-1", 204); got != "" {
		t.Fatal("delete replay returned a body", got)
	}
	if _, _, err := h.execute(t, "DELETE", root+"/"+row.ID+"?version=3", "", "delete-1"); !errors.Is(err, records.ErrConflict) {
		t.Fatal("version omitted from fingerprint", err)
	}
}

func TestConcurrentRecordCreatesWithOneKeyCommitOnce(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	h := replayHTTP{recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}, p}
	const n = 8
	start := make(chan struct{})
	type outcome struct {
		status int
		body   string
		err    error
	}
	out := make(chan outcome, n)
	for range n {
		go func() {
			<-start
			status, body, err := h.execute(t, "POST", "/records/Note", `{"values":{"name":"only once"}}`, "race")
			out <- outcome{status, body, err}
		}()
	}
	close(start)
	var first string
	for range n {
		v := <-out
		if v.status != 201 || v.err != nil || first != "" && first != v.body {
			t.Errorf("concurrent result %d %v matches first %t", v.status, v.err, first == v.body)
		}
		if first == "" {
			first = v.body
		}
	}
	var count int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM mpcrm_data.record_identity WHERE object_key='Note'`).Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
}

func TestRelationReplayDoesNotRequireCurrentVersionAndRejectsChangedTarget(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"links":{"type":"relation_many"}},"relations":{"links":{"targets":["Note"]}}}`)}})
	create := func() string {
		t.Helper()
		row, err := repo.Create(t.Context(), p, "Note", records.Change{Values: map[string]any{"name": "new"}})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	a, b, c := create(), create(), create()
	h := replayHTTP{recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}, p}
	prefix := "/records/Note/" + a + "/relations/links"
	repeat := func(method, path, body, key string, want int) {
		t.Helper()
		var first string
		for i := range 2 {
			status, result, err := h.execute(t, method, path, body, key)
			if err != nil || status != want || i != 0 && result != first {
				t.Fatalf("%s %s => %d (identical=%t) %v", method, path, status, result == first, err)
			}
			if status == 200 {
				var row records.Row
				if err := json.Unmarshal([]byte(result), &row); err != nil || len(row.Values) != 1 || len(row.RelationAccess) != 0 || row.Values["links"] == nil {
					t.Fatal("unexpected response projection", row, err)
				}
			} else if result != "" {
				t.Fatal("204 has body", result)
			}
			first = result
		}
	}
	repeat("PUT", prefix+"/Note/"+b+"?version=1", "", "link", 200)
	if _, _, err := h.execute(t, "PUT", prefix+"/Note/"+c+"?version=1", "", "link"); !errors.Is(err, records.ErrConflict) {
		t.Fatal("changed target accepted", err)
	}
	repeat("DELETE", prefix+"/Note/"+b+"?version=2", "", "unlink", 204)
	repeat("PUT", prefix, `{"values":{"links":[{"id":"`+c+`"}]},"version":3}`, "set", 200)
	repeat("DELETE", prefix+"?version=4", "", "clear", 204)
	repeat("PUT", prefix+"/Note/"+b+"?version=5", "", "relink", 200)
	unlink := prefix + "/Note/" + b + "?version=6"
	var first string
	for i, pref := range []string{"return=representation", "wait=5, return=representation"} {
		status, result, err := h.execute(t, "DELETE", unlink, "", "unlink-row", pref)
		if err != nil || status != 200 || i != 0 && result != first {
			t.Fatalf("unlink with projection: %d %q %v", status, result, err)
		}
		var row records.Row
		if err := json.Unmarshal([]byte(result), &row); err != nil || row.ID != a || row.Version != 7 || len(row.Values) != 1 {
			t.Fatal("missing updated source", row, err)
		}
		if links, ok := row.Values["links"].([]any); !ok || len(links) != 0 {
			t.Fatal("removed member in projection", row.Values)
		}
		first = result
	}
	if _, _, err := h.execute(t, "DELETE", unlink, "", "unlink-row"); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("changed representation reused receipt", err)
	}
	if _, _, err := h.execute(t, "DELETE", prefix+"/Note/"+b+"?version=2", "", "unlink", "return=representation"); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("minimal response reused for representation", err)
	}
	if status, _, err := h.execute(t, "DELETE", prefix+"?version=4", "", "clear", "return=representation"); err != nil || status != 204 {
		t.Fatal("Prefer changed whole-field deletion", status, err)
	}
}

func TestReplayRollsBackOnReceiptFailureAndWithholdsHistoricalDataAfterACLChange(t *testing.T) {
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	h := replayHTTP{recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}, p}
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `ALTER TABLE `+recordReplays+` ADD CONSTRAINT reject_receipt CHECK(status IS NULL)`); err != nil {
		t.Fatal(err)
	}
	body := `{"values":{"name":"private"}}`
	if _, _, err := h.execute(t, "POST", "/records/Note", body, "create"); err == nil {
		t.Fatal("saved mutation despite failure recording the response")
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM `+recordReplays+`) + (SELECT count(*) FROM mpcrm_data.record_identity WHERE object_key='Note')`).Scan(&count); err != nil || count != 0 {
		t.Fatal("partial transaction", count, err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE `+recordReplays+` DROP CONSTRAINT reject_receipt`); err != nil {
		t.Fatal(err)
	}
	if status, _, err := h.execute(t, "POST", "/records/Note", body, "create"); err != nil || status != 201 {
		t.Fatal(status, err)
	}
	if err := repo.publishACL(ctx, p, "Note", records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if _, result, err := h.execute(t, "POST", "/records/Note", body, "create"); !errors.Is(err, records.ErrForbidden) || result != "" {
		t.Fatal("retained historical data after policy change", result, err)
	}
}

func TestReplayRechecksIntegrationCredentialAndRowOwnership(t *testing.T) {
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"keeper":{"type":"relation"}},"relations":{"keeper":{"targets":["User"]}}}`)}})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}, {RoleID: role.ID, Action: "update", Scope: "own"}}
	if err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{OwnerField: "keeper", Grants: grants}); err != nil {
		t.Fatal(err)
	}
	note, err := repo.Create(ctx, admin, "Note", records.Change{Values: map[string]any{"name": "first", "keeperId": actor.SubjectID}})
	if err != nil {
		t.Fatal(err)
	}
	h := replayHTTP{recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}, actor}
	path := "/records/Note/" + note.ID
	body := `{"values":{"name":"private"},"version":1}`
	patch := func() (string, error) {
		_, result, err := h.execute(t, "PATCH", path, body, "own-change")
		return result, err
	}
	original, err := patch()
	if err != nil || !strings.Contains(original, `"private"`) {
		t.Fatal("did not save and project", original, err)
	}
	if repeated, err := patch(); err != nil || repeated != original {
		t.Fatal("unchanged access could not replay", repeated, err)
	}
	// A retyped identity can be valid on the other transport while its record
	// projection differs. The actor UUID alone cannot authorize an old response.
	verifier, err := iam.HashPassword(ctx, "browser identity test password")
	if err != nil {
		t.Fatal(err)
	}
	setType := func(kind string) {
		t.Helper()
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, "UPDATE "+accountUsers+" SET "+attr("userType")+"=$2,"+attr("login")+"=CASE WHEN $2='user' THEN 'browser.writer' END WHERE id=$1", actor.SubjectID, kind)
			if err != nil {
				return err
			}
			if kind == "user" {
				_, err = tx.Exec(ctx, "INSERT INTO "+accountCredentials+"(user_id,verifier) VALUES($1,$2)", actor.SubjectID, verifier)
			} else {
				_, err = tx.Exec(ctx, "DELETE FROM "+accountCredentials+" WHERE user_id=$1", actor.SubjectID)
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	setType("user")
	if id, _, err := accounts.Credential(ctx, "browser.writer"); err != nil || id != actor.SubjectID {
		t.Fatal("human identity was not provisioned", err)
	}
	h.actor = iam.Principal{SubjectID: actor.SubjectID}
	humanBody := `{"values":{"name":"human view"},"version":2}`
	if status, _, err := h.execute(t, "PATCH", path, humanBody, "human-edit"); err != nil || status != 200 {
		t.Fatal(status, err)
	}
	setType("api")
	h.actor = actor
	if _, _, err := h.execute(t, "PATCH", path, humanBody, "human-edit", "return=minimal"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("API inherited a browser receipt", err)
	}
	if _, result, err := h.execute(t, "PATCH", path, humanBody, "human-edit"); !errors.Is(err, records.ErrForbidden) || result != "" {
		t.Fatal("integration credential inherited a browser projection after retyping", result, err)
	}
	// Simulate credentials being narrowed after the transport has authenticated.
	if _, err := pool.Exec(ctx, `UPDATE `+recordKeys+` SET scopes=ARRAY['records:write'] WHERE id=$1`, key.ID); err != nil {
		t.Fatal(err)
	}
	if result, err := patch(); !errors.Is(err, records.ErrForbidden) || result != "" {
		t.Fatal("missing live read scope did not withhold receipt", result, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE `+recordKeys+` SET scopes=ARRAY['records:read','records:write'] WHERE id=$1`, key.ID); err != nil {
		t.Fatal(err)
	}
	// The grants still admit some records, but this particular row changed owner.
	if _, err := repo.Update(ctx, admin, "Note", note.ID, records.Change{Version: 3, Values: map[string]any{"keeperId": admin.SubjectID}}); err != nil {
		t.Fatal(err)
	}
	if result, err := patch(); !errors.Is(err, records.ErrForbidden) || result != "" {
		t.Fatal("historical projection survived ownership transfer", result, err)
	}
	if err := accounts.RevokeRecordKey(ctx, admin, key.ID); err != nil {
		t.Fatal(err)
	}
	if result, err := patch(); !errors.Is(err, iam.ErrInvalidCredential) || result != "" {
		t.Fatal("revoked credential reached receipt", result, err)
	}
}

func TestDraftTaskContextRollsBackAndReplaysWithOriginalCard(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"settings":{"tasksEnabled":true}}`)}})
	client, ns := draftredis.Client(t)
	store := redis.NewDraftStore(client, ns)
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	note := fCreate(t, repo, p, "Note", map[string]any{"name": "Source"})
	target := records.Ref{Object: "Note", ID: note.ID}
	missing := records.Ref{Object: "Note", ID: records.NewID()}
	d, err := svc.Open(ctx, p, "Task", "")
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Task", ID: d.ID}
	d, err = svc.Patch(ctx, p, ref, d.Revision, records.DraftPatch{Values: map[string]any{"name": "Follow up"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveTask(ctx, p, ref, d.Revision, records.TaskDraftSave{Context: missing}); err == nil {
		t.Fatal("attached to a missing source")
	}
	if _, err := repo.Get(ctx, p, "Task", ref.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("orphaned task", err)
	}
	var parentID string
	for range 2 {
		row, err := svc.SaveTask(ctx, p, ref, d.Revision, records.TaskDraftSave{Context: target})
		if err != nil || row.ID != ref.ID || row.Version != 1 {
			t.Fatal(row, err)
		}
		id, _ := row.Values["parentTaskId"].(string)
		if id == "" || parentID != "" && parentID != id {
			t.Fatal("missing or different CRM parent", row)
		}
		parentID = id
	}
	parent, err := repo.Get(ctx, p, "Task", parentID)
	if err != nil || parent.Values["name"] != "Source" || parent.Values["isCrmRoot"] != true {
		t.Fatal("expected the owning task", parent, err)
	}
	links, err := repo.TaskContexts(ctx, p, ref.ID, 0)
	if err != nil || len(links.Items) != 1 || links.Items[0].Object != "Note" || links.Items[0].ID != note.ID {
		t.Fatal(links, err)
	}
	if _, err := svc.SaveTask(ctx, p, ref, d.Revision, records.TaskDraftSave{Context: missing}); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("replayed with a different context", err)
	}
	if _, err := svc.Save(ctx, p, ref, d.Revision); !errors.Is(err, records.ErrReplayKeyConflict) {
		t.Fatal("replayed without the context", err)
	}
}

func TestDraftCancellationDuringHistoryAppendThawsRevision(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	client, ns := draftredis.Client(t)
	store := redis.NewDraftStore(client, ns)
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	d, err := svc.Open(ctx, p, "Note", "")
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Note", ID: d.ID}
	patch := func(name string) records.DraftPatch {
		return records.DraftPatch{Values: map[string]any{"name": name}}
	}
	d, err = svc.Patch(ctx, p, ref, d.Revision, patch("Before"))
	if err != nil {
		t.Fatal(err)
	}
	// The receipt is already written by the time the journal requests
	// this lock. Wait for the actual blocked statement before cancelling.
	blocker, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback(context.Background())
	if _, err = blocker.Exec(ctx, changeCommitLock); err != nil {
		t.Fatal(err)
	}
	saveCtx, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan error, 1)
	go func(revision int64) {
		_, err := svc.Save(saveCtx, p, ref, revision)
		done <- err
	}(d.Revision)
	for {
		var waiting bool
		err := blocker.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_locks
 WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))`).Scan(&waiting)
		if err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-done:
			t.Fatal("save ended before waiting for journal", err)
		case <-time.After(5 * time.Millisecond):
		}
	}
	stop()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled save", err)
	}
	if err := blocker.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	var saved bool
	if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+recordReplays+" WHERE actor=$1 AND replay_key=$2) OR EXISTS(SELECT FROM "+lifecycle+" WHERE id=$3)", p.SubjectID, draftReceiptKey(p.KeyID, d.ID), d.ID).Scan(&saved); err != nil || saved {
		t.Fatal("receipt or record survived rollback", saved, err)
	}
	edited, err := svc.Patch(ctx, p, ref, d.Revision, patch("After"))
	if err != nil || edited.Revision != d.Revision+1 {
		t.Fatal("revision must be editable immediately after rollback", edited, err)
	}
	row, err := svc.Save(ctx, p, ref, edited.Revision)
	if err != nil || row.ID != d.ID || row.Version != 1 || row.Values["name"] != "After" {
		t.Fatal("resave after cancellation", row, err)
	}
}

func TestReplayFailureOutcome(t *testing.T) {
	for _, tc := range []struct {
		name  string
		ready bool
		err   error
		want  drafts.Outcome
	}{
		{"disconnect before commit", false, io.ErrUnexpectedEOF, drafts.RolledBack},
		{"disconnect awaiting commit reply", true, io.ErrUnexpectedEOF, drafts.Unknown},
		{"commit replied ROLLBACK", true, pgx.ErrTxCommitRollback, drafts.RolledBack},
		{"deferred constraint failed", true, &pgconn.PgError{Code: "23503", SeverityUnlocalized: "ERROR"}, drafts.RolledBack},
		{"deferred trigger rejected commit", true, &pgconn.PgError{Code: "P0001", SeverityUnlocalized: "ERROR"}, drafts.RolledBack},
		{"server reports unknown completion", true, &pgconn.PgError{Code: "40003", SeverityUnlocalized: "ERROR"}, drafts.Unknown},
		{"server reports unknown transaction resolution", true, &pgconn.PgError{Code: "08007", SeverityUnlocalized: "ERROR"}, drafts.Unknown},
		{"server stopped", true, &pgconn.PgError{Code: "57P01", SeverityUnlocalized: "FATAL"}, drafts.Unknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := replayFailureOutcome(tc.ready, tc.err); got != tc.want {
				t.Fatalf("outcome = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestRecordRetryStopsAtTransactionBoundary(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		serialization := &pgconn.PgError{Code: "40001"}
		for _, tc := range []struct {
			name     string
			failure  error
			attempts int
		}{
			{"serialization", serialization, maxRecordAttempts},
			{"deadlock", &pgconn.PgError{Code: "40P01"}, maxRecordAttempts},
			{"stale version", records.ErrVersionConflict, 1},
			{"duplicate key", &pgconn.PgError{Code: "23505"}, 1},
			{"lost commit reply", io.ErrUnexpectedEOF, 1},
			{"publication after commit", &rolePublicationError{cause: serialization}, 1},
		} {
			var calls int
			err := retryRecordTransaction(t.Context(), nil, func(bool) error { calls++; return tc.failure })
			if calls != tc.attempts || err != tc.failure {
				t.Fatalf("%s: attempts=%d, err=%v", tc.name, calls, err)
			}
		}
		ctx, cancel := context.WithCancel(t.Context())
		var calls int
		var retries atomic.Int64
		err := retryRecordTransaction(ctx, &retries, func(bool) error {
			calls++
			cancel()
			return serialization
		})
		if calls != 1 || !errors.Is(err, context.Canceled) || retries.Load() != 0 {
			t.Fatalf("cancelled retry: attempts=%d, err=%v", calls, err)
		}
	})
}

func TestRecordRetrySharesIndexPreferenceOnlyDuringSerializationRetries(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var retries atomic.Int64
		done := make(chan error, 1)
		go func() {
			first := true
			done <- retryRecordTransaction(t.Context(), &retries, func(indexed bool) error {
				if first {
					first = false
					if indexed {
						return errors.New("unexpected preference before a conflict")
					}
					return &pgconn.PgError{Code: "40001"}
				}
				if !indexed {
					return errors.New("retry ignored a serialization failure")
				}
				return nil
			})
		}()
		synctest.Wait()
		err := retryRecordTransaction(t.Context(), &retries, func(indexed bool) error {
			if !indexed {
				t.Fatal("overlapping writer ignored the pending retry")
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil || retries.Load() != 0 {
			t.Fatal(err, retries.Load())
		}
	})
}

func TestBrowserPatchReceiptAfterRevocation(t *testing.T) {
	ctx := t.Context()
	f, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	actor := discussionMember(t, f, admin, "writer@example.com")
	other := discussionMember(t, f, admin, "reader@example.com")
	role := fCreate(t, f, admin, "Role", map[string]any{"key": "writer", "name": "Writer", "users": []any{map[string]any{"id": actor.SubjectID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
	if err := f.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	note := fCreate(t, f, admin, "Note", map[string]any{"name": "before"})
	h := replayHTTP{recordhttp.Handler{Repository: f, Snapshot: f.snapshot}, actor}
	path := "/records/Note/" + note.ID
	const body = `{"version":1,"values":{"name":"private"}}`
	const prefer = "return=minimal"
	status, original, err := h.execute(t, "PATCH", path, body, "save")
	if status != 200 || err != nil || !strings.Contains(original, "private") {
		t.Fatal(status, original, err)
	}
	if status, got, err := h.execute(t, "PATCH", path, body, "save", prefer); status != 200 || got != original || err != nil {
		t.Fatal(status, got, err)
	}
	if err := f.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.execute(t, "PATCH", path, body, "save"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+recordReplays+" SET body=NULL WHERE actor=$1 AND replay_key='save'", actor.SubjectID); err != nil {
		t.Fatal(err)
	}
	if status, got, err := h.execute(t, "PATCH", path, body, "save", prefer); status != 204 || got != "" || err != nil {
		t.Fatal(status, got, err)
	}
	for _, tc := range []struct {
		p         iam.Principal
		key, body string
	}{{actor, "new", body}, {actor, "save", strings.Replace(body, "private", "different", 1)}, {other, "save", body}} {
		h.actor = tc.p
		if status, got, err := h.execute(t, "PATCH", path, tc.body, tc.key, prefer); err == nil || got != "" {
			t.Fatal(status, got, err)
		}
	}

	h.actor = actor
	if _, err := pool.Exec(ctx, "INSERT INTO "+pendingRoleACL+" (role_id,actor,replay_key) VALUES ($1,$2,'save')", role.ID, actor.SubjectID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.execute(t, "PATCH", path, body, "save", prefer); err == nil {
		t.Fatal("confirmed a pending publication")
	}
}
