package postgres

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

// Checking the proposed memberships needs no database, reserving no identity
// and allowing unfilled or disconnected sibling drafts.
func TestPreviewSelectedGraphLinks(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"},"tags":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"},"tags":{"targets":["Item"],"inverseOf":"tagged"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation","settings":{"unique":true}},"tagged":{"type":"relation_many"}},"relations":{"owner":{"targets":["Container"]},"tagged":{"targets":["Container"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Run("inverse claims from two containers reference one untracked owner", func(t *testing.T) {
		g, err := records.NewGraph(c, "Container", records.Row{})
		if err != nil {
			t.Fatal(err)
		}
		other, err := g.Draft("Container")
		if err != nil {
			t.Fatal(err)
		}
		untracked := records.Ref{Object: "Item", ID: records.NewID()}
		in := map[records.Ref]records.Input{}
		for _, node := range g.Records() {
			if err = g.SetLinks(node.Ref(), "items", untracked); err != nil {
				t.Fatal(err)
			}
			in[node.Ref()], err = records.DecodeDraftValues(c, iam.Principal{}, node.Ref(), node.Assignments(), true)
			if err != nil {
				t.Fatal(err)
			}
		}
		session := recordTx{recordModel: newRecordModel(c)}
		issues, err := session.previewGraphLinks(g, in, other.Ref(), map[string]bool{"items": true})
		if err != nil || len(issues) != 1 || issues[0].ID != other.Ref().ID || issues[0].Field != "items" || issues[0].Code != "conflicting_relation" {
			t.Fatal(issues, err)
		}
	})
	for _, tc := range []struct {
		name, field, expected string
		side, claims          int
		clash                 bool
	}{
		{"two inverse owners", "items", "relation_occupied", 0, 2, false},
		{"ordinary many is unrestricted", "tags", "", 0, 2, false},
		{"reverse replacement", "items", "", 0, 1, false},
		{"contradictory reverse endpoint", "items", "conflicting_relation", 0, 1, true},
		{"contradictory owning endpoint", "items", "conflicting_relation", 1, 1, true},
		{"many-to-many contradiction", "tags", "conflicting_relation", 0, 1, true},
		{"unselected field is left for its own edit", "items", "", 2, 2, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := records.NewID()
			g, err := records.NewGraph(c, "Container", records.Row{ID: records.NewID(), Version: 1, Values: map[string]any{"items": []any{map[string]any{"id": old, "name": "old owner"}}}})
			if err != nil {
				t.Fatal(err)
			}
			ref := g.Root().Ref()
			owners := []records.Ref{}
			for i := 0; i < tc.claims; i++ {
				item, err := g.Draft("Item")
				if err != nil {
					t.Fatal(err)
				}
				owners = append(owners, item.Ref())
			}
			if _, err := g.Draft("Item"); err != nil {
				t.Fatal(err)
			}
			if err := g.SetLinks(ref, tc.field, owners...); err != nil {
				t.Fatal(err)
			}
			opposite := "owner"
			if tc.field == "tags" {
				opposite = "tagged"
			}
			if tc.clash {
				if err := g.SetLinks(owners[0], opposite); err != nil {
					t.Fatal(err)
				}
			}
			in := map[records.Ref]records.Input{}
			for _, rec := range g.Records() {
				values, err := records.DecodeDraftValues(c, iam.Principal{}, rec.Ref(), rec.Assignments(), rec.IsDraft())
				if err != nil {
					t.Fatal(err)
				}
				in[rec.Ref()] = values
			}
			target, field := ref, tc.field
			if tc.side == 1 {
				target, field = owners[0], opposite
			}
			if tc.side == 2 {
				field = "name"
			}
			session := recordTx{recordModel: newRecordModel(c)}
			issues, err := session.previewGraphLinks(g, in, target, map[string]bool{field: true})
			if err != nil {
				t.Fatal(err)
			}
			if tc.expected == "" {
				if len(issues) != 0 {
					t.Fatal("valid or unselected membership diagnosed", issues)
				}
				return
			}
			if len(issues) != 1 || issues[0].Object != target.Object || issues[0].ID != target.ID || issues[0].Field != field || issues[0].Code != tc.expected {
				t.Fatalf("want %s for %v.%s, got %+v", tc.expected, target, field, issues)
			}
		})
	}
}

func TestPreviewExplicitUniqueInverseReplacementAgreesWithFinalSave(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"fields":{"owner":{"type":"relation","settings":{"unique":true}}},"relations":{"owner":{"targets":["Container"]}}}`)},
	})
	ctx := t.Context()
	add := func(obj string, values map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, admin, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	u := add("Container", map[string]any{"name": "container"})
	a := add("Item", map[string]any{"name": "old", "ownerId": u.ID})
	u, err := repo.Get(ctx, admin, "Container", u.ID)
	if err != nil {
		t.Fatal(err)
	}
	b := records.Node{Object: "Item", ID: records.NewID(), Values: map[string]any{"name": "new", "ownerId": u.ID}}
	container := records.Node{Object: "Container", ID: u.ID, Version: u.Version, Values: map[string]any{"items": []any{map[string]any{"id": b.ID}}}}
	selected := map[records.Ref]map[string]any{
		{Object: b.Object, ID: b.ID}:                 b.Values,
		{Object: container.Object, ID: container.ID}: container.Values,
	}
	problems, err := repo.PreviewDraft(ctx, admin, b, []records.Node{container}, selected)
	if err != nil || len(problems) != 0 {
		t.Fatalf("explicit inverse releases old owner, got %v, %v", problems, err)
	}
	before, err := repo.Get(ctx, admin, "Item", a.ID)
	if err != nil || before.Version != a.Version || before.Values["ownerId"] != u.ID {
		t.Fatal("preview moved the FK", before, err)
	}
	if _, err := repo.Create(ctx, admin, b.Object, records.Change{ID: b.ID, Values: b.Values, Related: []records.Node{container}}); err != nil {
		t.Fatal("final save diverged from preview", err)
	}
	// Deleted owners no longer belong to the inverse membership, yet their
	// retained physical row still holds the unique FK. It cannot be released
	// by a replacement on a collection that no longer contains it.
	saved, err := repo.Get(ctx, admin, b.Object, b.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.Delete(ctx, admin, b.Object, b.ID, saved.Version); err != nil {
		t.Fatal(err)
	}
	u, err = repo.Get(ctx, admin, container.Object, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	b.ID = records.NewID()
	container.Version = u.Version
	container.Values = map[string]any{"items": []any{map[string]any{"id": b.ID}}}
	selected = map[records.Ref]map[string]any{{Object: b.Object, ID: b.ID}: b.Values}
	problems, err = repo.PreviewDraft(ctx, admin, b, []records.Node{container}, selected)
	if err != nil || len(problems) != 1 || problems[0].ID != b.ID || problems[0].Field != "owner" || problems[0].Code != "relation_occupied" {
		t.Fatal("retained FK was incorrectly assumed releasable", problems, err)
	}
}
