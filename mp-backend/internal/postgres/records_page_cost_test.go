package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Count both direct and batched statements. Tag rows from the actual body
// projection so a small wire response cannot hide repeated hydration.
type pageCostTrace struct {
	importQueries
	hydrated        int64
	counts, offsets int
}

func (tr *pageCostTrace) TraceQueryStart(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(d.SQL, "SELECT count(*) FROM "+objectTable("Note")+" o") {
		tr.counts++
	}
	if strings.Contains(d.SQL, " OFFSET ") && strings.Contains(d.SQL, objectTable("Note")+" o") {
		tr.offsets++
	}
	if strings.HasPrefix(d.SQL, "SELECT") && strings.Contains(d.SQL, "o."+attr("body")) {
		ctx = context.WithValue(ctx, tr, true)
	}
	return tr.importQueries.TraceQueryStart(ctx, conn, d)
}

func (tr *pageCostTrace) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryEndData) {
	if ctx.Value(tr) != nil {
		tr.hydrated += d.CommandTag.RowsAffected()
	}
}

func costReader(t *testing.T, r *RecordRepository, pool *pgxpool.Pool) (*RecordRepository, *pageCostTrace) {
	t.Helper()
	cfg := pool.Config()
	tr := new(pageCostTrace)
	cfg.ConnConfig.Tracer = tr
	db, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	return (&Service{sessionPool: db}).Records(r.snapshot), tr
}

func TestRulePageCost(t *testing.T) {
	c := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"active":{"type":"boolean"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation"},"note":{"type":"short_text","settings":{"rules":{"visible":[{"field":"folder.active","op":"eq","value":true}],"validation":{"invalidWhen":[{"field":"folder.active","op":"eq","value":true}],"message":"Check folder"}}}}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	reader, tr := costReader(t, r, pool)
	a := fCreate(t, r, p, "Folder", map[string]any{"name": "a", "active": false})
	ids := []string{}
	for range 100 {
		b := fCreate(t, r, p, "Entry", map[string]any{"name": "b", "folderId": a.ID})
		ids = append(ids, b.ID)
	}
	// A later change outside the entry graph makes the condition true.
	if _, err := r.Update(c, p, "Folder", a.ID, records.Change{Version: a.Version, Values: map[string]any{"active": true}}); err != nil {
		t.Fatal(err)
	}
	var one int64
	for _, n := range []int{1, 10, 100} {
		tr.n.Store(0)
		page, err := reader.GetMany(c, p, "Entry", ids[:n])
		if err != nil || len(page) != n {
			t.Fatal(err, len(page))
		}
		for i, row := range page {
			visible := row.RuleStates["note"].Visible
			if row.ID != ids[i] || visible == nil || *visible || len(row.Warnings) != 1 || row.Warnings[0].Code != "invalid_when" || row.Warnings[0].Severity != "warning" {
				t.Fatal(i, row)
			}
		}
		calls := tr.n.Load()
		t.Logf("%d detail rows: %d SQL", n, calls)
		if n == 1 {
			one = calls
		} else if calls > one+1 {
			t.Errorf("%d rows needed %d calls vs %d for one", n, calls, one)
		}
	}
	tr.n.Store(0)
	exported, err := reader.ExportRows(c, p, "Entry", ids)
	if err != nil || len(exported) != len(ids) {
		t.Fatal(err, len(exported))
	}
	for i, row := range exported {
		if row.ID != ids[i] || len(row.RuleStates) > 0 || len(row.Warnings) > 0 || row.Values["folderId"] != a.ID {
			t.Fatal(row)
		}
	}
	t.Logf("%d export rows: %d SQL", len(ids), tr.n.Load())
	if calls := tr.n.Load(); calls >= one {
		t.Errorf("export loaded a visibility predicate: %d SQL vs %d", calls, one)
	}
}

func TestInverseClearCost(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	writer, tr := costReader(t, r, pool)
	var one int64
	for _, n := range []int{1, 10, 100} {
		a := fCreate(t, r, p, "Folder", map[string]any{"name": "a"})
		var ids []string
		for range n {
			b := fCreate(t, r, p, "Entry", map[string]any{"name": "b", "folderId": a.ID})
			ids = append(ids, b.ID)
		}
		a, err := r.Get(ctx, p, "Folder", a.ID)
		if err != nil {
			t.Fatal(err)
		}
		tr.n.Store(0)
		_, err = writer.Update(ctx, p, "Folder", a.ID, records.Change{Version: a.Version, Values: map[string]any{"entries": []any{}}})
		if err != nil {
			t.Fatal(err)
		}
		calls := tr.n.Load()
		t.Logf("clear %d: %d SQL", n, calls)
		if n == 1 {
			one = calls
		} else if calls > one+3 {
			t.Errorf("%d cleared owners needed %d calls vs %d for one", n, calls, one)
		}
		rows, err := r.GetMany(ctx, p, "Entry", ids)
		if err != nil || len(rows) != n {
			t.Fatal(err, len(rows))
		}
		for _, row := range rows {
			if row.Version != 2 || row.Values["folderId"] != nil {
				t.Fatal(row)
			}
		}
	}
}

func TestHeavyPageCost(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"body":{"type":"long_text"}}}`)}})
	reader, tr := costReader(t, r, pool)
	body := strings.Repeat("x", 256*1024)
	seen := map[string]bool{}
	for range 100 {
		row := fCreate(t, r, p, "Note", map[string]any{"name": "test", "body": body})
		seen[row.ID] = false
	}
	q := records.Query{Fields: []string{"body"}, Limit: 100}
	var got int
	for {
		before := tr.hydrated
		page, err := reader.Query(ctx, p, "Note", q)
		if err != nil || len(page.Items) != min(15, 100-got) {
			t.Fatal(err, len(page.Items), got)
		}
		t.Logf("returned %d rows, hydrated %d", len(page.Items), tr.hydrated-before)
		for _, row := range page.Items {
			if done, ok := seen[row.ID]; !ok || done || row.Values["body"] != body {
				t.Fatal("unexpected, repeated or truncated row", row.ID)
			}
			seen[row.ID] = true
			got++
		}
		q.Cursor = page.NextCursor
		if q.Cursor == "" {
			break
		}
	}
	if got != 100 || tr.hydrated < 100 || tr.hydrated > 120 {
		t.Fatalf("returned %d rows, hydrated %d", got, tr.hydrated)
	}
}

func TestInverseRemovalBudget(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"],"cascadeDelete":true}}}`)},
	})
	a := fCreate(t, r, p, "Folder", map[string]any{"name": "a"})
	// A collection can grow beyond the replacement limit over many prior writes.
	columns := []string{"id", attr("folderId"), attr("name"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById")}
	stmt := `WITH data AS MATERIALIZED (SELECT gen_random_uuid() id, n FROM generate_series(1,$3::int) n),
 ids AS (INSERT INTO ` + accountIdentities + `(id,object_key) SELECT id,'Entry' FROM data RETURNING id),
 versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
 INSERT INTO ` + objectTable("Entry") + "(" + strings.Join(columns, ",") + ") SELECT id,$1,'Row ' || n,now(),now(),$2,$2 FROM data"
	_, err := pool.Exec(ctx, stmt, a.ID, p.SubjectID, maxGraphReferences+1)
	if err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Folder", a.ID, records.Change{Version: a.Version, Values: map[string]any{"entries": []any{}}})
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].ID != a.ID || issues[0].Field != "entries" || issues[0].Code != "relation_limit" {
		t.Fatal(err, issues)
	}
	if _, err = r.PreviewLifecycle(ctx, p, "Folder", a.ID, "delete", a.Version); !errors.Is(err, records.ErrCascadeLimit) {
		t.Fatal("cascade preview exceeded budget", err)
	}
	if err = r.Delete(ctx, p, "Folder", a.ID, a.Version); !errors.Is(err, records.ErrCascadeLimit) {
		t.Fatal("cascade exceeded budget", err)
	}
	current, err := r.Get(ctx, p, "Folder", a.ID)
	if err != nil || current.Version != a.Version || len(current.Values["entries"].([]any)) != maxGraphReferences+1 {
		t.Fatal("oversized clear changed the graph", err)
	}
}

func TestBatchFKConflictKeepsSubmittedAddressAndRollsBack(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"settings":{"indexes":{"groups":[{"fields":["folder","name"],"unique":true}]}},"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	a := fCreate(t, r, p, "Folder", map[string]any{"name": "a"})
	var wanted []any
	var ids []string
	for range 2 {
		b := fCreate(t, r, p, "Entry", map[string]any{"name": "same"})
		wanted = append(wanted, map[string]any{"id": b.ID})
		ids = append(ids, b.ID)
	}
	_, err := r.Update(ctx, p, "Folder", a.ID, records.Change{Version: a.Version, Values: map[string]any{"entries": wanted}})
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].ID != a.ID || issues[0].Field != "entries" || issues[0].Code != "unique" {
		t.Fatal(err, issues)
	}
	for _, id := range ids {
		item, err := r.Get(ctx, p, "Entry", id)
		if err != nil || item.Version != 1 || item.Values["folderId"] != nil {
			t.Fatal(item, err)
		}
	}
}

func TestQueryPageBound(t *testing.T) {
	escaped := strings.Repeat("<>&\n\u0001\u2028\u2029\"\\\xff", 128)
	image := &fieldtypes.ImageVariant{ID: escaped, Width: math.MaxInt, Height: math.MinInt}
	for _, row := range []records.Row{
		{},
		{ID: escaped, Version: math.MinInt64, Values: map[string]any{escaped: escaped, "num": int64(math.MinInt64), "null": nil, "bool": false}},
		{Avatar: image, Cover: image},
		{RelationAccess: map[string]records.RelationAccess{escaped: {Avatar: image, Cover: image}, "team": {CanOpen: true}}},
		{RelatedValues: map[string]any{escaped: strings.Repeat("\u0001", 1024)}},
		{Values: map[string]any{"tags": []any{"a", "b", []any(nil), map[string]any(nil)}, "links": []any{
			map[string]any{"name": escaped, "canOpen": false, "avatar": map[string]any{"id": escaped, "width": 128, "height": 128}},
		}}},
	} {
		encoded, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		rows := []records.Row{row, row}
		left, ok := queryPageBound(rows, queryPageBytes)
		if !ok || queryPageBytes-left < 2*len(encoded) {
			t.Fatalf("bound %d (supported %v), encoded %d", queryPageBytes-left, ok, 2*len(encoded))
		}
		if _, ok := queryPageBound(rows, 2*len(encoded)-1); ok {
			t.Fatal("accepted over-budget page")
		}
	}
	for _, row := range []records.Row{
		{WorkflowTask: &records.WorkflowTask{RunID: records.NewID()}},
		{Warnings: []records.FieldError{{Code: "test"}}},
		{RuleStates: map[string]records.RuleState{"team": {}}},
		{Values: map[string]any{"raw": json.RawMessage("null")}},
		{Values: map[string]any{"deep": []any{[]any{[]any{[]any{[]any{"end"}}}}}}},
	} {
		if _, ok := queryPageBound([]records.Row{row}, queryPageBytes); ok {
			t.Fatal("expected exact encoding for", row)
		}
	}
}

func TestQueryPageBudgetAcrossChunks(t *testing.T) {
	prefix := []records.Row{{ID: records.NewID(), Values: map[string]any{"name": "<Deal>"}, RelationAccess: map[string]records.RelationAccess{"client": {CanOpen: true}}}}
	tail := []records.Row{{Values: map[string]any{"body": ""}}, {}}
	head, _ := json.Marshal(prefix[0])
	base, _ := json.Marshal(tail[0])
	for _, extra := range []int{0, 1} {
		budget := queryPageBudget{remaining: queryPageBytes}
		if n, next, err := budget.take(nil, prefix, false); err != nil || n != 1 || next != maxQueryChunk || budget.exact {
			t.Fatalf("ordinary first chunk: accepted %d, next %d, exact %v, error %v", n, next, budget.exact, err)
		}
		tail[0].Values["body"] = strings.Repeat("x", queryPageBytes-len(head)-len(base)+extra)
		if n, _, err := budget.take(prefix, tail, true); err != nil || n != 1-extra || !budget.exact {
			t.Fatalf("limit + %d: accepted %d, exact %v, error %v", extra, n, budget.exact, err)
		}
	}
}

func TestQueryPageBudgetLargeSample(t *testing.T) {
	// This sample fits the budget even after pessimistic escaping, but the
	// choice of the next fetch size depends on its actual encoded size.
	sample := []records.Row{{Values: map[string]any{"body": strings.Repeat("x", queryPageBytes/40)}}}
	data, err := json.Marshal(sample[0])
	if err != nil {
		t.Fatal(err)
	}
	budget := queryPageBudget{remaining: queryPageBytes}
	n, next, err := budget.take(nil, sample, false)
	if err != nil || n != 1 || next != queryPageBytes/len(data) || budget.remaining != queryPageBytes-len(data) {
		t.Fatalf("accepted %d, next %d, left %d, error %v", n, next, budget.remaining, err)
	}
	invalid := []records.Row{{Values: map[string]any{"invalid": json.RawMessage("{")}}}
	if _, _, err := budget.take(sample, invalid, true); err == nil {
		t.Fatal("expected JSON encoding error")
	}
}

func BenchmarkLinkedPageBudget(b *testing.B) {
	rows := make([]records.Row, 200)
	for i := range rows {
		row := &rows[i]
		row.ID, row.Version = records.NewID(), 1
		row.Values = make(map[string]any)
		for j := range 80 {
			row.Values[fmt.Sprintf("field%d", j)] = int64(i + j)
		}
		row.RelationAccess = make(map[string]records.RelationAccess)
		for j := range 20 {
			key := fmt.Sprintf("link%d", j)
			row.Values[key+"Id"], row.Values[key+"Name"] = records.NewID(), "Partner"
			row.RelationAccess[key] = records.RelationAccess{CanOpen: true}
		}
		row.RelatedValues = map[string]any{"link0.phone": "+12025550129"}
		row.Avatar = &fieldtypes.ImageVariant{ID: records.NewID(), Width: 128, Height: 128}
	}
	for _, exact := range []bool{true, false} {
		b.Run(fmt.Sprintf("exact=%v", exact), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				budget := queryPageBudget{remaining: queryPageBytes, exact: exact}
				for _, offset := range []int{0, 100} {
					n, _, err := budget.take(rows[:offset], rows[offset:offset+100], offset == 100)
					if err != nil || n != 100 || budget.exact != exact {
						b.Fatalf("accepted %d rows, exact %v, error %v", n, budget.exact, err)
					}
				}
			}
		})
	}
}

// A mixed page must keep independent row scopes even when several roots
// use the same path. A denied target suppresses only its own root's hint.
func TestRulePageTwoHopsScopes(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Zone.json":   {Data: []byte(`{"fields":{"active":{"type":"boolean"},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)},
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"zone":{"type":"relation"}},"relations":{"zone":{"targets":["Zone"]}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation"},"note":{"type":"short_text","settings":{"rules":{"visible":[{"field":"folder.zone.active","op":"eq","value":true}]}}}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	actor, role := costActor(t, r, p)
	for _, obj := range []string{"Entry", "Folder", "Zone"} {
		policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "all"}}}
		if obj == "Zone" {
			policy.OwnerField = "owner"
			policy.Grants[0].Scope = "own"
		}
		if err := r.publishACL(ctx, p, obj, policy); err != nil {
			t.Fatal(err)
		}
	}
	reader, tr := costReader(t, r.RecordRepository, pool)
	var ids []string
	for i := range 10 {
		owner := actor.SubjectID
		if i%2 == 1 {
			owner = p.SubjectID
		}
		zone := fCreate(t, r.RecordRepository, p, "Zone", map[string]any{"name": "zone", "ownerId": owner, "active": true})
		folder := fCreate(t, r.RecordRepository, p, "Folder", map[string]any{"name": "folder", "zoneId": zone.ID})
		entry := fCreate(t, r.RecordRepository, p, "Entry", map[string]any{"name": "entry", "folderId": folder.ID})
		ids = append(ids, entry.ID)
	}
	var pair int64
	for _, n := range []int{2, 10} {
		tr.n.Store(0)
		page, err := reader.GetMany(ctx, actor, "Entry", ids[:n])
		if err != nil || len(page) != n {
			t.Fatal(err, len(page))
		}
		for i, row := range page {
			state, present := row.RuleStates["note"]
			if present != (i%2 == 0) || present && (state.Visible == nil || *state.Visible) {
				t.Fatal(i, row)
			}
		}
		if n == 2 {
			pair = tr.n.Load()
		} else if tr.n.Load() != pair {
			t.Fatalf("two-hop load grew from %d to %d queries", pair, tr.n.Load())
		}
	}
}

func costActor(t *testing.T, r *aclFixture, p iam.Principal) (iam.Principal, string) {
	t.Helper()
	ctx := t.Context()
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r.RecordRepository, p, "Role", map[string]any{"name": "writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}}})
	return actor, role.ID
}

func TestInverseClearWithScopedWriter(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation"},"owner":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]},"owner":{"targets":["User"]}}}`)},
	})
	actor, role := costActor(t, r, p)
	for _, obj := range []string{"Entry", "Folder"} {
		policy := records.ObjectACL{}
		for _, action := range []string{"read", "update", "relate"} {
			scope := "all"
			if obj == "Entry" {
				policy.OwnerField = "owner"
				if action != "read" {
					scope = "own"
				}
			}
			policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role, Action: action, Scope: scope})
		}
		if err := r.publishACL(ctx, p, obj, policy); err != nil {
			t.Fatal(err)
		}
	}
	writer, tr := costReader(t, r.RecordRepository, pool)
	var pair int64
	for _, n := range []int{2, 10, 11} {
		a := fCreate(t, r.RecordRepository, p, "Folder", map[string]any{"name": "a"})
		for i := range n {
			owner := actor.SubjectID
			if i == 10 {
				owner = p.SubjectID
			}
			fCreate(t, r.RecordRepository, p, "Entry", map[string]any{"name": "b", "folderId": a.ID, "ownerId": owner})
		}
		a, err := r.Get(ctx, p, "Folder", a.ID)
		if err != nil {
			t.Fatal(err)
		}
		tr.n.Store(0)
		_, err = writer.Update(ctx, actor, "Folder", a.ID, records.Change{Version: a.Version, Values: map[string]any{"entries": []any{}}})
		if n == 11 {
			if !errors.Is(err, records.ErrNotFound) {
				t.Fatalf("unexpected authorization result: %v", err)
			}
			row, err := r.Get(ctx, p, "Folder", a.ID)
			if err != nil || row.Version != a.Version || len(row.Values["entries"].([]any)) != n {
				t.Fatal("partial clear", err)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("scoped clear %d: %d SQL", n, tr.n.Load())
		if n == 2 {
			pair = tr.n.Load()
		} else if tr.n.Load() != pair {
			t.Fatalf("scoped checks grew from %d to %d", pair, tr.n.Load())
		}
	}
}

func TestInverseClearRequiredOwners(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Entry"],"inverseOf":"folder"}}}`)},
		"definition/objects/Entry.json":  {Data: []byte(`{"fields":{"folder":{"type":"relation","settings":{"required":true}}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	writer, tr := costReader(t, r, pool)
	var pair int64
	for _, n := range []int{2, 10} {
		a := fCreate(t, r, p, "Folder", map[string]any{"name": "a"})
		expected := map[string]bool{}
		for range n {
			b := fCreate(t, r, p, "Entry", map[string]any{"name": "b", "folderId": a.ID})
			expected[b.ID] = true
		}
		a, err := r.Get(ctx, p, "Folder", a.ID)
		if err != nil {
			t.Fatal(err)
		}
		tr.n.Store(0)
		_, err = writer.Update(ctx, p, "Folder", a.ID, records.Change{Version: a.Version, Values: map[string]any{"entries": []any{}}})
		for _, issue := range records.ValidationIssues(err) {
			if issue.Object != "Entry" || !expected[issue.ID] || issue.Field != "folder" || issue.Code != "required" {
				t.Fatal(issue)
			}
			delete(expected, issue.ID)
		}
		if len(expected) != 0 {
			t.Fatal("missing required owner diagnostics", err, expected)
		}
		if n == 2 {
			pair = tr.n.Load()
		} else if tr.n.Load() != pair {
			t.Fatalf("required owner checks grew from %d to %d", pair, tr.n.Load())
		}
		after, err := r.Get(ctx, p, "Folder", a.ID)
		if err != nil || after.Version != a.Version || len(after.Values["entries"].([]any)) != n {
			t.Fatal("required link removal did not roll back", err)
		}
	}
}
