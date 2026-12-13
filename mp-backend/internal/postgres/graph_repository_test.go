package postgres

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestPaymentGraphRulesRollbackAndCommittedNotification(t *testing.T) {
	repo, pool, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Payment.json": {Data: []byte(`{"fields":{"amount":{"type":"currency"},"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Line"],"inverseOf":"payment"}}}`)},
		"definition/objects/Line.json":    {Data: []byte(`{"fields":{"payment":{"type":"relation","settings":{"required":true}}},"relations":{"payment":{"targets":["Payment"]}}}`)},
	})
	var attempts, notifications int
	repo = repo.WithGraphRules(records.GraphRules{
		BeforeSave: func(ctx context.Context, p iam.Principal, g *records.Graph) error {
			attempts++
			if g.Root().Ref().Object == "Payment" && g.Root().IsDraft() {
				val, ok, err := g.Value(g.Root().Ref(), "amount")
				if err != nil || !ok || val.Type() != "currency" {
					t.Fatalf("missing typed value %v %v", ok, err)
				}
				return g.Root().Assign(map[string]any{"name": "Receipt"})
			}
			return nil
		},
		Committed: func(p iam.Principal, ref records.Ref) {
			notifications++
			var got int
			if err := pool.QueryRow(t.Context(), "SELECT count(*) FROM mpcrm_data.record_identity WHERE id=$1", ref.ID).Scan(&got); err != nil || got != 1 {
				t.Fatal("notified before commit", got, err)
			}
		},
	})
	ctx := t.Context()
	g, err := records.NewGraph(repo.snapshot(), "Payment", records.Row{})
	if err != nil {
		t.Fatal(err)
	}
	root := g.Root()
	a, err := g.Draft("Line")
	if err != nil {
		t.Fatal(err)
	}
	b, err := g.Draft("Line")
	if err != nil {
		t.Fatal(err)
	}
	if err = root.Assign(map[string]any{"name": "Payment", "amountCurrency": "RUB", "amountValue": "100.01"}); err != nil {
		t.Fatal(err)
	}
	if err = a.Assign(map[string]any{"name": "First"}); err != nil {
		t.Fatal(err)
	}
	if err = g.SetLinks(root.Ref(), "lines", a.Ref(), b.Ref()); err != nil {
		t.Fatal(err)
	}
	if links, err := g.Links(b.Ref(), "payment"); err != nil || !slices.Equal(links, []records.Ref{root.Ref()}) {
		t.Fatal("uncommitted inverse", links, err)
	}
	err = g.Save(ctx, admin, repo)
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].ID != b.Ref().ID || issues[0].Field != "name" || issues[0].Code != "required" {
		t.Fatalf("unaddressed error: %v %#v", err, issues)
	}
	for _, n := range g.Records() {
		if !n.IsDraft() {
			t.Fatal("failed commit promoted a draft")
		}
		if _, err := repo.Get(ctx, admin, n.Ref().Object, n.Ref().ID); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("partial graph: %v", err)
		}
	}
	if notifications != 0 || root.Current()["name"] != "Payment" {
		t.Fatal("failed rule attempt changed caller state")
	}
	if err = b.Assign(map[string]any{"name": "Second"}); err != nil {
		t.Fatal(err)
	}
	if err = g.Save(ctx, admin, repo); err != nil {
		t.Fatal(err)
	}
	if notifications != 1 || attempts != 2 || root.Version() != 1 || root.Current()["name"] != "Receipt" || b.Current()["paymentId"] != root.Ref().ID {
		t.Fatal("invalid committed graph", root.Current(), b.Current(), notifications, attempts)
	}
	// A persisted graph retains current versions. Submit only changed members,
	// with a connecting relation intent to the existing records.
	if err = g.SetLinks(root.Ref(), "lines", b.Ref(), a.Ref()); err != nil {
		t.Fatal(err)
	}
	if err = b.Assign(map[string]any{"name": "Revised"}); err != nil {
		t.Fatal(err)
	}
	if err = g.Save(ctx, admin, repo); err != nil {
		t.Fatal(err)
	}
	if b.Version() < 2 || b.Current()["name"] != "Revised" || notifications != 2 {
		t.Fatal("existing node update failed", b.Version(), b.Current())
	}

	// A successful replay hit must not rerun rules or notify a second time.
	cmd := records.ReplayCommand{Key: "graph-rule-replay", Object: "Line", Action: "create", ReadRequired: true}
	exec := func(records.Repository, *metadata.Catalog) (records.MutationResponse, error) {
		return records.MutationResponse{}, errors.New("unexpected replay execution")
	}
	do := func(tx records.Repository, _ *metadata.Catalog) (records.MutationResponse, error) {
		_, err := tx.Create(ctx, admin, "Line", records.Change{Values: map[string]any{"name": "Replay", "paymentId": root.Ref().ID}})
		return records.MutationResponse{Status: 201}, err
	}
	if _, err := repo.Replay(ctx, admin, cmd, do); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Replay(ctx, admin, cmd, exec); err != nil {
		t.Fatal(err)
	}
	if notifications != 3 || attempts != 4 {
		t.Fatalf("replayed callback: notifications=%d attempts=%d", notifications, attempts)
	}
	// Single-member endpoints present the same desired logical state to rules.
	reject := errors.New("test rule rejects unlinking this payment")
	checked := false
	guarded := repo.WithGraphRules(records.GraphRules{BeforeSave: func(ctx context.Context, p iam.Principal, g *records.Graph) error {
		checked = true
		refs, err := g.Links(g.Root().Ref(), "lines")
		if err != nil {
			return err
		}
		if slices.Contains(refs, b.Ref()) {
			t.Fatal("rule saw membership before the requested unlink")
		}
		return reject
	}, Committed: func(iam.Principal, records.Ref) { t.Fatal("failed link command notified") }})
	row, err := repo.Get(ctx, admin, "Payment", root.Ref().ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = guarded.ChangeLink(ctx, admin, "Payment", row.ID, "lines", b.Ref(), false, row.Version); !checked || !errors.Is(err, reject) {
		t.Fatal("targeted link skipped business rule", err)
	}
	still, err := repo.Get(ctx, admin, "Line", b.Ref().ID)
	if err != nil || still.Values["paymentId"] != root.Ref().ID {
		t.Fatal("failed rule unlinked committed FK", err)
	}

}

func TestGraphSaveIncludesDraftAddedByRule(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Line"]}}}`)},
		"definition/objects/Line.json":  {Data: []byte(`{}`)},
	})
	var child records.Ref
	repo = repo.WithGraphRules(records.GraphRules{BeforeSave: func(ctx context.Context, p iam.Principal, g *records.Graph) error {
		line, err := g.Draft("Line")
		if err != nil {
			return err
		}
		child = line.Ref()
		if err = line.Assign(map[string]any{"name": "Generated"}); err != nil {
			return err
		}
		return g.EditMembership(g.Root().Ref(), "lines", child, true)
	}})
	g, err := records.NewGraph(repo.snapshot(), "Batch", records.Row{})
	if err != nil {
		t.Fatal(err)
	}
	if err = g.Root().Assign(map[string]any{"name": "Batch"}); err != nil {
		t.Fatal(err)
	}
	if err = g.Save(t.Context(), admin, repo); err != nil {
		t.Fatal(err)
	}
	line, ok := g.Lookup(child)
	if !ok || line.Version() != 1 || line.Current()["name"] != "Generated" {
		t.Fatal("incomplete committed graph")
	}
}

func TestGraphSingleReplacementCanBeClearedFromInverse(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation"},"peer":{"type":"relation"}},"relations":{"owner":{"targets":["Container"]},"peer":{"targets":["Container"]}}}`)},
	})
	a := fCreate(t, repo, admin, "Container", map[string]any{"name": "original"})
	b := fCreate(t, repo, admin, "Container", map[string]any{"name": "replacement"})
	item := fCreate(t, repo, admin, "Item", map[string]any{"name": "item", "ownerId": a.ID, "peerId": b.ID})
	graph, err := records.NewGraph(repo.snapshot(), "Item", item)
	if err != nil {
		t.Fatal(err)
	}
	other, err := graph.Track("Container", b)
	if err != nil {
		t.Fatal(err)
	}
	root := graph.Root().Ref()
	if err := graph.EditMembership(root, "owner", other.Ref(), true); err != nil {
		t.Fatal(err)
	}
	if err := graph.EditMembership(other.Ref(), "items", root, false); err != nil {
		t.Fatal(err)
	}
	if links, err := graph.Links(root, "owner"); err != nil || len(links) != 0 {
		t.Fatalf("projected owner = %v, %v", links, err)
	}
	if err := graph.Save(t.Context(), admin, repo); err != nil {
		t.Fatal(err)
	}
	if graph.Root().Current()["ownerId"] != nil {
		t.Fatal("the previous owner was restored")
	}
}

func TestGraphRetriesSerializationFailureAtCommit(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte("{}")}})
	ctx := t.Context()
	// A sequence survives rollback, so exactly the first COMMIT is rejected.
	_, err := pool.Exec(ctx, `CREATE SEQUENCE reject_first;
CREATE FUNCTION fail_first_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF nextval('reject_first') = 1 THEN
   RAISE EXCEPTION 'serialization failure' USING ERRCODE = '40001';
 ELSIF current_setting('transaction_isolation') <> 'serializable'
    OR current_setting('plan_cache_mode') <> 'force_custom_plan'
    OR current_setting('enable_seqscan') <> 'off' THEN
   RAISE EXCEPTION 'unexpected isolation or planner settings during retry';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER fail_first AFTER INSERT ON `+objectTable("Note")+`
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_first_commit()`)
	if err != nil {
		t.Fatal(err)
	}
	var attempts, committed int
	repo = repo.WithGraphRules(records.GraphRules{
		BeforeSave: func(context.Context, iam.Principal, *records.Graph) error { attempts++; return nil },
		Committed:  func(iam.Principal, records.Ref) { committed++ },
	})
	row, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "once"}})
	if err != nil || row.Version != 1 || attempts != 2 || committed != 1 {
		t.Fatalf("row=%v err=%v attempts=%d notifications=%d", row, err, attempts, committed)
	}
	list, err := repo.List(ctx, p, "Note", records.ListOptions{Limit: 10})
	if err != nil || len(list) != 1 || list[0].ID != row.ID {
		t.Fatalf("unexpected committed rows: %v, %v", list, err)
	}
	changes, err := repo.Changes(ctx, p, records.Ref{Object: "Note"}, 0, 10)
	if err != nil || len(changes.Items) != 1 || changes.Items[0].ID != row.ID || changes.Items[0].EventID <= 1 {
		t.Fatal("aborted event must leave only a sequence gap", changes, err)
	}
}
