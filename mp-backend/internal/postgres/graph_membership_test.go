package postgres

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestGraphSaveComposesReplacementWithOppositeMembershipEdit(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{
			"fields":{"items":{"type":"relation_many"},"contents":{"type":"relation_many"}},
			"relations":{"items":{"targets":["Item"],"inverseOf":"owner"},"contents":{"targets":["Item"],"inverseOf":"boxes"}}
		}`)},
		"definition/objects/Item.json": {Data: []byte(`{
			"fields":{"owner":{"type":"relation"},"boxes":{"type":"relation_many"},"peer":{"type":"relation"}},
			"relations":{"owner":{"targets":["Container"]},"boxes":{"targets":["Container"]},"peer":{"targets":["Container"]}}
		}`)},
	})

	for _, tc := range []struct {
		replace, edit string
		inverse       bool
	}{
		{"owner", "items", false},
		{"items", "owner", true},
		{"boxes", "contents", false},
		{"contents", "boxes", true},
	} {
		t.Run(tc.replace, func(t *testing.T) {
			box := fCreate(t, repo, admin, "Container", map[string]any{"name": "box"})
			// A second relation keeps the graph connected even when the edited edge is absent.
			item := fCreate(t, repo, admin, "Item", map[string]any{"name": "item", "peerId": box.ID})
			g, err := records.NewGraph(repo.snapshot(), "Item", item)
			if err != nil {
				t.Fatal(err)
			}
			container, err := g.Track("Container", box)
			if err != nil {
				t.Fatal(err)
			}
			a, b := g.Root().Ref(), container.Ref()
			if tc.inverse {
				a, b = b, a
			}
			check := func(ref records.Ref, field string, want ...records.Ref) {
				t.Helper()
				if got, err := g.Links(ref, field); err != nil || !slices.Equal(got, want) {
					t.Fatalf("%s.%s: got %v, %v, want %v", ref.Object, field, got, err, want)
				}
			}
			if err := g.SetLinks(a, tc.replace, b); err != nil {
				t.Fatal(err)
			}
			if err := g.EditMembership(b, tc.edit, a, false); err != nil {
				t.Fatal(err)
			}
			check(a, tc.replace)
			check(b, tc.edit)
			if err := g.Save(t.Context(), admin, repo); err != nil {
				t.Fatalf("remove: %v %+v", err, records.ValidationIssues(err))
			}
			check(a, tc.replace)
			check(b, tc.edit)

			if err := g.SetLinks(a, tc.replace); err != nil {
				t.Fatal(err)
			}
			if err := g.EditMembership(b, tc.edit, a, true); err != nil {
				t.Fatal(err)
			}
			check(a, tc.replace, b)
			check(b, tc.edit, a)
			if err := g.Save(t.Context(), admin, repo); err != nil {
				t.Fatalf("add: %v %+v", err, records.ValidationIssues(err))
			}
			check(a, tc.replace, b)
			check(b, tc.edit, a)

			// A rule can revise a submitted replacement on its working copy.
			if err := g.SetLinks(a, tc.replace, b); err != nil {
				t.Fatal(err)
			}
			withRule := repo.WithGraphRules(records.GraphRules{
				BeforeSave: func(_ context.Context, _ iam.Principal, working *records.Graph) error {
					return working.EditMembership(b, tc.edit, a, false)
				},
			})
			if err := g.Save(t.Context(), admin, withRule); err != nil {
				t.Fatalf("rule: %v %+v", err, records.ValidationIssues(err))
			}
			check(a, tc.replace)
			check(b, tc.edit)

			// Opposite edits of the same edge must agree even without a replacement.
			if err := g.EditMembership(a, tc.replace, b, true); err != nil {
				t.Fatal(err)
			}
			if err := g.EditMembership(b, tc.edit, a, false); err != nil {
				t.Fatal(err)
			}
			check(a, tc.replace)
			check(b, tc.edit)
			if err := g.Save(t.Context(), admin, repo); err != nil {
				t.Fatalf("opposite edits: %v %+v", err, records.ValidationIssues(err))
			}
			check(a, tc.replace)
			check(b, tc.edit)

			// Two explicit replacements remain independent constraints.
			if err := g.SetLinks(a, tc.replace, b); err != nil {
				t.Fatal(err)
			}
			if err := g.SetLinks(b, tc.edit); err != nil {
				t.Fatal(err)
			}
			if _, err := g.Links(a, tc.replace); !errors.Is(err, records.ErrInvalid) {
				t.Fatalf("read conflicting assignments: %v", err)
			}
			err = g.Save(t.Context(), admin, repo)
			if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "conflicting_relation" {
				t.Fatalf("saved conflicting assignments: %v %+v", err, issues)
			}
		})
	}
}
