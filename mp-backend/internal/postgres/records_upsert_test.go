package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func upsertFixture(t *testing.T, scope string, actions ...string) (*aclFixture, access.Principal, access.Principal) {
	t.Helper()
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Lead.json": {Data: []byte(`{
 "settings":{"indexes":{"fields":[{"field":"name","dedup":true},{"field":"email","unique":true,"dedup":true},{"field":"phone","dedup":true}],"groups":[{"id":17,"fields":["source","external"],"unique":true}]}},
 "fields":{"phone":{"type":"phone"},"amount":{"type":"decimal"},"restricted":{"type":"phone"},"email":{"type":"email"},"source":{"type":"short_text"},"external":{"type":"integer"}}
 }`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Integrator", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Integrator", "key": "integrator", "users": []any{map[string]any{"id": actor.SubjectID}}})
	var grants []records.RoleGrant
	for _, action := range actions {
		grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: scope, FieldAccess: map[string]metadata.AccessLevel{"restricted": metadata.AccessNone}})
	}
	if err := repo.publishACL(ctx, admin, "Lead", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	return repo, actor, admin
}

func TestNameSuggestionNeverSelectsUpsertDestination(t *testing.T) {
	ctx := t.Context()
	repo, actor, _ := upsertFixture(t, "all", "read", "create", "update")
	const obj = "Lead"
	type data = map[string]any
	first, err := repo.Upsert(ctx, actor, obj, data{"name": "Ирина Соколова", "email": "a@example.test"})
	if err != nil || first.Row == nil {
		t.Fatal(first, err)
	}
	input := data{"name": "ирина соколова", "email": "b@example.test"}
	hits, err := repo.Duplicates(ctx, actor, obj, input, "")
	if err != nil || len(hits) != 1 || hits[0].Unique || hits[0].ID != first.Row.ID {
		t.Fatal(hits, err)
	}
	second, err := repo.Upsert(ctx, actor, obj, input)
	if err != nil || second.Row == nil || second.Row.ID == first.Row.ID || second.Row.Values["email"] != "b@example.test" {
		t.Fatal(second, err)
	}
}

func TestUpsertMatchesOneActiveRecord(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "all", "read", "create", "update")
	queue, err := repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, repo.RecordRepository, repo.pool, admin, queue}
	f.publish("leadChanges", `{"label":"Lead changes","scope":"record","object":"Lead","trigger":{"events":["create","update"]},"start":"done","nodes":{"done":{"kind":"end"}}}`)
	type values = map[string]any
	input := values{"name": "A", "email": "a@EXAMPLE.TEST", "source": "CRM", "external": 1}
	a, err := repo.Upsert(ctx, actor, "Lead", input)
	if err != nil || a.Row.Version != 1 || a.Row.Values["email"] != "a@example.test" {
		t.Fatal(a, err)
	}
	input["name"] = "A2"
	a2, err := repo.Upsert(ctx, actor, "Lead", input)
	if err != nil || a2.Row.ID != a.Row.ID || a2.Row.Version != 2 || a2.Row.Values["name"] != "A2" {
		t.Fatal(a2, err)
	}
	h, err := repo.History(ctx, admin, records.Ref{Object: "Lead", ID: a.Row.ID}, records.HistoryQuery{})
	if err != nil || len(h.Items) != 2 || h.Items[1].Action != "create" || h.Items[1].After["name"] != "A" ||
		h.Items[0].Action != "update" || h.Items[0].Before["name"] != "A" || h.Items[0].After["name"] != "A2" ||
		h.Items[0].ActorID != actor.SubjectID || h.Items[0].Version != 2 {
		t.Fatal("upsert history", h, err)
	}
	f.drain()
	var runs int
	if err := repo.pool.QueryRow(ctx, "SELECT count(*) FROM "+workflowRuns+" WHERE key='leadChanges' AND status='completed'").Scan(&runs); err != nil || runs != 2 {
		t.Fatal("upsert workflow runs", runs, err)
	}
	a3, err := repo.Upsert(ctx, actor, "Lead", values{"name": "A3", "source": "CRM", "external": 1})
	if err != nil || a3.Row.ID != a.Row.ID || a3.Row.Version != 3 || a3.Row.Values["email"] != "a@example.test" {
		t.Fatal(a3, err)
	}
	b, err := repo.Upsert(ctx, actor, "Lead", values{"name": "B", "source": "CRM", "external": 2})
	if err != nil || b.Row.ID == a.Row.ID || b.Row.Version != 1 {
		t.Fatal(b, err)
	}
	if row, err := repo.Upsert(ctx, actor, "Lead", values{"email": "a@example.test", "source": "CRM", "external": 2}); err != nil || row.Row != nil || !records.ValidID(row.ConflictID) {
		t.Fatal("ambiguous", row, err)
	}
	for _, v := range []values{{"name": "no key"}, {"email": nil}, {"source": "CRM"}, {"external": 3}} {
		if _, err := repo.Upsert(ctx, actor, "Lead", v); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(v, err)
		}
	}
	if err := repo.Delete(ctx, admin, "Lead", a.Row.ID, a3.Row.Version); err != nil {
		t.Fatal(err)
	}
	next, err := repo.Upsert(ctx, actor, "Lead", input)
	if err != nil || next.Row.Version != 1 || next.Row.ID == a.Row.ID {
		t.Fatal("tombstone matched", next, err)
	}
}

func TestUpsertRechecksCredentialsAndGrants(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "all", "read", "create")
	data := map[string]any{"name": "A", "email": "a@example.test"}
	for _, p := range []access.Principal{admin, {SubjectID: actor.SubjectID, KeyID: actor.KeyID, KeyScopes: []string{iam.RecordReadScope}}, {SubjectID: actor.SubjectID, KeyID: actor.KeyID, KeyScopes: []string{iam.RecordWriteScope}}} {
		if _, err := repo.Upsert(ctx, p, "Lead", data); !errors.Is(err, records.ErrForbidden) {
			t.Fatal(err)
		}
	}
	row, err := repo.Upsert(ctx, actor, "Lead", data)
	if err != nil || row.Row.Version != 1 {
		t.Fatal(row, err)
	}
	data["name"] = "Changed"
	if _, err := repo.Upsert(ctx, actor, "Lead", data); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	got, err := repo.Get(ctx, admin, "Lead", row.Row.ID)
	if err != nil || got.Values["name"] != "A" || got.Version != 1 {
		t.Fatal(got, err)
	}
}

func TestUpsertCannotClaimHiddenRecord(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "own", "read", "create", "update")
	hidden := fCreate(t, repo, admin, "Lead", map[string]any{"name": "private", "email": "old@example.test", "source": "CRM", "external": 1})
	row, err := repo.Upsert(ctx, actor, "Lead", map[string]any{"name": "public", "email": "old@example.test"})
	if err != nil || row.Row != nil || !records.ValidID(row.ConflictID) {
		t.Fatal(row, err)
	}
	// A second key can match a readable row. A conflicting key held by a
	// hidden row must still produce only the same opaque conflict.
	own, err := repo.Upsert(ctx, actor, "Lead", map[string]any{"name": "own", "email": "own@example.test"})
	if err != nil {
		t.Fatal(err)
	}
	row, err = repo.Upsert(ctx, actor, "Lead", map[string]any{"email": "own@example.test", "source": "CRM", "external": 1})
	if err != nil || row.Row != nil || !records.ValidID(row.ConflictID) {
		t.Fatal(row, err)
	}
	if got, err := repo.Get(ctx, admin, "Lead", own.Row.ID); err != nil || got.Version != 1 {
		t.Fatal("partially edited", got, err)
	}
	got, err := repo.Get(ctx, admin, "Lead", hidden.ID)
	if err != nil || got.Values["name"] != "private" || got.Version != 1 {
		t.Fatal(got, err)
	}
}

func TestUpsertConflictPreservesOuterHistory(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "own", "read", "create", "update")
	fCreate(t, repo, admin, "Lead", map[string]any{"name": "Private", "email": "taken@example.test"})
	// Keep an earlier write in the same transaction. The failed insert in
	// the savepoint must leave no record or event alongside the conflict.
	command := records.ReplayCommand{Key: "conflict", Fingerprint: sha256.Sum256([]byte("conflict")), Object: "Lead", Action: "upsert", ReadRequired: true}
	_, err := repo.Replay(ctx, actor, command, func(tx records.Repository, _ *metadata.Catalog) (records.MutationResponse, error) {
		if _, err := tx.Create(ctx, actor, "Lead", records.Change{Values: map[string]any{"name": "Kept"}}); err != nil {
			return records.MutationResponse{}, err
		}
		result, err := tx.(records.UpsertRepository).Upsert(ctx, actor, "Lead", map[string]any{"name": "Rejected", "email": "taken@example.test"})
		if err != nil {
			return records.MutationResponse{}, err
		}
		if result.ConflictID == "" {
			t.Fatalf("expected conflict: %+v", result)
		}
		body, err := json.Marshal(result)
		return records.MutationResponse{Status: 202, Body: body}, err
	})
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := repo.pool.QueryRow(ctx, "SELECT count(*) FROM "+recordChanges+" WHERE object_key='Lead' AND actor_id=$1", actor.SubjectID).Scan(&count); err != nil || count != 1 {
		t.Fatal("committed lead events", count, err)
	}
}

func TestUpsertWithOnlyUpdate(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "all", "read", "update")
	existing := fCreate(t, repo, admin, "Lead", map[string]any{"name": "existing", "email": "old@example.test"})
	got, err := repo.Upsert(ctx, actor, "Lead", map[string]any{"name": "edited", "email": "old@example.test"})
	if err != nil || got.Row.Version != 2 || got.Row.ID != existing.ID || got.Row.Values["name"] != "edited" {
		t.Fatal(got, err)
	}
	if _, err := repo.Upsert(ctx, actor, "Lead", map[string]any{"name": "new", "email": "new@example.test"}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
}

func TestConcurrentUpsertRetriesWithReceipt(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	fixture, actor, _ := upsertFixture(t, "all", "read", "create", "update")
	// Both snapshots have chosen create before either graph writes the key.
	ready := make(chan struct{})
	var arrivals, commits atomic.Int32
	repo := fixture.WithGraphRules(records.GraphRules{
		BeforeSave: func(ctx context.Context, _ access.Principal, g *records.Graph) error {
			if g.Root().IsDraft() && arrivals.Add(1) == 2 {
				close(ready)
			}
			select {
			case <-ready:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		Committed: func(access.Principal, records.Ref) { commits.Add(1) },
	})
	type result struct {
		key string
		row records.Row
		err error
	}
	upsert := func(actor access.Principal, name string) result {
		command := records.ReplayCommand{Key: name, Fingerprint: sha256.Sum256([]byte(name)), Object: "Lead", Action: "upsert", ReadRequired: true}
		out, err := repo.Replay(ctx, actor, command, func(tx records.Repository, _ *metadata.Catalog) (records.MutationResponse, error) {
			row, err := tx.(records.UpsertRepository).Upsert(ctx, actor, "Lead", map[string]any{"email": "same@example.test", "name": name})
			if err != nil {
				return records.MutationResponse{}, err
			}
			raw, err := json.Marshal(row.Row)
			return records.MutationResponse{Status: 200, Body: raw}, err
		})
		result := result{key: name, err: err}
		if err == nil {
			result.err = json.Unmarshal(out.Body, &result.row)
		}
		return result
	}
	results := make(chan result, 2)
	for _, key := range []string{"left", "right"} {
		go func() { results <- upsert(actor, key) }()
	}
	a, b := <-results, <-results
	if a.err != nil || b.err != nil || a.row.ID == "" || a.row.ID != b.row.ID || a.row.Version+b.row.Version != 3 || commits.Load() != 2 {
		t.Fatal(a, b, commits.Load())
	}
	replay := upsert(actor, a.key)
	if replay.err != nil || replay.row.ID != a.row.ID || replay.row.Version != a.row.Version || replay.row.Values["name"] != a.key || commits.Load() != 2 {
		t.Fatal(replay)
	}
	changes, err := repo.Changes(ctx, actor, records.Ref{Object: "Lead"}, 0, 10)
	if err != nil || len(changes.Items) != 2 || changes.Items[0].Action != "create" || changes.Items[1].Action != "update" ||
		changes.Items[0].ID != a.row.ID || changes.Items[1].ID != a.row.ID || changes.Items[1].Version != 2 {
		t.Fatal("events after concurrent upsert and receipt replay", changes, err)
	}
	actor.KeyScopes = []string{iam.RecordReadScope}
	if denied := upsert(actor, a.key); !errors.Is(denied.err, records.ErrForbidden) || denied.row.ID != "" {
		t.Fatal(denied)
	}
}

func TestUpsertConflictKeepsInputAndReplay(t *testing.T) {
	ctx := t.Context()
	repo, actor, admin := upsertFixture(t, "all", "read", "create", "update")
	// A database created before upsert must also accept deferred receipts.
	if err := pgx.BeginFunc(ctx, repo.service.sessionPool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "ALTER TABLE "+recordReplays+" DROP CONSTRAINT record_response_status, ADD CHECK(status IN(200,201,204))"); err != nil {
			return err
		}
		return reconcileRecordReplays(ctx, tx)
	}); err != nil {
		t.Fatal(err)
	}
	a := fCreate(t, repo, admin, "Lead", map[string]any{"name": "first", "email": "a@example.test", "restricted": "+12025550129"})
	for _, contact := range []string{"+12025550129", "+12025550130"} {
		if _, err := repo.Upsert(ctx, actor, "Lead", map[string]any{"email": "a@example.test", "restricted": contact}); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("restricted contact", err)
		}
	}
	b := fCreate(t, repo, admin, "Lead", map[string]any{"name": "second", "source": "CRM", "external": 2})
	const amount = "9007199254740993.125"
	values := map[string]any{"name": "preserve", "tags": "Проверка", "source": "CRM", "external": 2, "email": "a@EXAMPLE.TEST", "amount": json.Number(amount)}
	// Hidden fields cannot be smuggled into an administrator's queue.
	values["restricted"] = "+12025550131"
	if _, err := repo.Upsert(ctx, actor, "Lead", values); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	delete(values, "restricted")
	raw, err := json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	command := records.ReplayCommand{Key: "submission", Fingerprint: sha256.Sum256(raw), Object: "Lead", Action: "upsert", ReadRequired: true}
	attempts := 0
	submit := func() string {
		t.Helper()
		response, err := repo.Replay(ctx, actor, command, func(tx records.Repository, _ *metadata.Catalog) (records.MutationResponse, error) {
			attempts++
			outcome, err := tx.(records.UpsertRepository).Upsert(ctx, actor, "Lead", values)
			if err != nil {
				return records.MutationResponse{}, err
			}
			if outcome.Row != nil || !records.ValidID(outcome.ConflictID) {
				t.Fatal(outcome)
			}
			body, err := json.Marshal(outcome)
			return records.MutationResponse{Status: 202, Body: body}, err
		})
		if err != nil || response.Status != 202 {
			t.Fatal(response, err)
		}
		var body map[string]string
		if err := json.Unmarshal(response.Body, &body); err != nil || len(body) != 1 || !records.ValidID(body["conflictId"]) {
			t.Fatal(body, err)
		}
		return body["conflictId"]
	}
	id := submit()
	if next := submit(); id != next || attempts != 1 {
		t.Fatal(id, next, attempts)
	}
	var count int
	if err := repo.service.sessionPool.QueryRow(ctx, `SELECT count(*) FROM `+upsertConflicts).Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	if tags, err := repo.TagCatalog(ctx, admin); err != nil || len(tags.Items) != 0 {
		t.Fatal("a conflict saved for review must not publish proposed tags", tags, err)
	}
	var subject, storedEmail, storedAmount, storedTags string
	err = repo.service.sessionPool.QueryRow(ctx, `SELECT actor::text,values->>'email',values->>'amount',values->>'tags' FROM `+upsertConflicts+` WHERE id=$1 AND object_key='Lead' AND resolved_at IS NULL`, id).Scan(&subject, &storedEmail, &storedAmount, &storedTags)
	if err != nil || subject != actor.SubjectID || storedEmail != "a@EXAMPLE.TEST" || storedAmount != amount || storedTags != "Проверка" {
		t.Fatal(subject, storedEmail, storedAmount, storedTags, err)
	}
	for _, old := range []records.Row{a, b} {
		got, err := repo.Get(ctx, admin, "Lead", old.ID)
		if err != nil || got.Version != old.Version {
			t.Fatal(got, err)
		}
	}
}

func TestUpsertReviewContactChange(t *testing.T) {
	ctx := t.Context()
	repo, actor, _ := upsertFixture(t, "all", "read", "create", "update")
	values := map[string]any{"email": "a@example.test", "source": "CRM", "external": 4, "name": "original"}
	first, err := repo.Upsert(ctx, actor, "Lead", values)
	if err != nil || first.Row == nil {
		t.Fatal(err)
	}
	values["phone"] = " +12025550129 "
	saved, err := repo.Upsert(ctx, actor, "Lead", values)
	if err != nil || saved.Row == nil || saved.Row.Values["phone"] != "+12025550129" {
		t.Fatal(saved, err)
	}
	delete(values, "email")
	unchanged, err := repo.Upsert(ctx, actor, "Lead", values)
	if err != nil || unchanged.Row == nil || unchanged.Row.ID != first.Row.ID {
		t.Fatal(unchanged, err)
	}
	for _, change := range []map[string]any{
		{"email": "a@example.test", "phone": "+12025550130", "name": "wrong"},
		{"source": "CRM", "external": 4, "email": "b@example.test", "name": "wrong"},
	} {
		got, err := repo.Upsert(ctx, actor, "Lead", change)
		if err != nil || got.Row != nil || !records.ValidID(got.ConflictID) {
			t.Fatal(got, err)
		}
	}
	current, err := repo.Get(ctx, actor, "Lead", first.Row.ID)
	if err != nil || current.Version != unchanged.Row.Version || current.Values["name"] != "original" || current.Values["email"] != "a@example.test" || current.Values["phone"] != "+12025550129" {
		t.Fatal(current, err)
	}
}
