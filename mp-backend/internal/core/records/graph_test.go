package records

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func paymentCatalog(t *testing.T) *metadata.Catalog {
	t.Helper()
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Payment.json": {Data: []byte(`{"fields":{"amount":{"type":"currency"},"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Line"],"inverseOf":"payment"}}}`)},
		"definition/objects/Line.json":    {Data: []byte(`{"fields":{"payment":{"type":"relation"}},"relations":{"payment":{"targets":["Payment"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestDraftGraphKeepsIdentityPresenceAndInverseMembership(t *testing.T) {
	c := paymentCatalog(t)
	g, err := NewGraph(c, "Payment", Row{})
	if err != nil {
		t.Fatal(err)
	}
	a, err := g.Draft("Line")
	if err != nil {
		t.Fatal(err)
	}
	b, err := g.Draft("Line")
	if err != nil {
		t.Fatal(err)
	}
	root := g.Root()
	if err = g.SetLinks(root.Ref(), "lines", a.Ref(), b.Ref()); err != nil {
		t.Fatal(err)
	}
	links, err := g.Links(a.Ref(), "payment")
	if err != nil || !slices.Equal(links, []Ref{root.Ref()}) {
		t.Fatalf("inverse %#v %v", links, err)
	}
	if err = root.Assign(map[string]any{"name": "Invoice", "amountValue": "0.02", "amountCurrency": "RUB"}); err != nil {
		t.Fatal(err)
	}
	if v, ok, err := g.Value(root.Ref(), "amount"); err != nil || !ok || v.Type() != "currency" {
		t.Fatalf("compound value: %v %v %v", v, ok, err)
	}
	_, err = g.Validate(access.Principal{})
	if !errors.Is(err, ErrInvalid) || len(ValidationIssues(err)) != 2 {
		t.Fatalf("expected independent draft errors: %v", err)
	}
	if err = g.SetLinks(a.Ref(), "payment"); err != nil {
		t.Fatal(err)
	}
	if _, err = g.Links(root.Ref(), "lines"); !errors.Is(err, ErrInvalid) {
		t.Fatal("contradictory endpoint assignments", err)
	}
	a.Revert()
	if _, err = g.Track("Line", Row{ID: a.Ref().ID}); !errors.Is(err, ErrInvalid) {
		t.Fatal("duplicate identity accepted")
	}
	loaded, err := NewGraph(c, "Payment", Row{ID: NewID(), Version: 4, Values: map[string]any{"name": nil}})
	if err != nil {
		t.Fatal(err)
	}
	if err = loaded.Root().Assign(map[string]any{"name": nil}); err != nil {
		t.Fatal(err)
	}
	if !loaded.Root().IsAssigned("name") || loaded.Root().Changed("name") {
		t.Fatal("presence and equality were conflated")
	}
	if _, err = loaded.Validate(access.Principal{}); !errors.Is(err, ErrInvalid) {
		t.Fatal("explicit null did not validate")
	}
	loaded.Root().Revert()
	if _, err = loaded.Validate(access.Principal{}); err != nil {
		t.Fatal("untouched historical value prevented PATCH", err)
	}
	lineA, lineB := NewID(), NewID()
	existing, err := NewGraph(c, "Payment", Row{ID: NewID(), Version: 1, Values: map[string]any{"lines": []any{map[string]any{"id": lineA, "name": "First"}, map[string]any{"id": lineB, "name": "Second"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if err = existing.SetLinks(existing.Root().Ref(), "lines", Ref{"Line", lineB}, Ref{"Line", lineA}); err != nil {
		t.Fatal(err)
	}
	if existing.Root().Changed("lines") || !existing.Root().IsAssigned("lines") {
		t.Fatal("labels or order changed relation identity")
	}
	partial, err := NewGraph(c, "Payment", Row{ID: NewID(), Version: 1, Values: map[string]any{"lines": []any{map[string]any{"name": "only a label"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok, err := partial.Value(partial.Root().Ref(), "lines"); err != nil || ok {
		t.Fatal("partial relation became a value", ok, err)
	}
	if refs, err := partial.Links(partial.Root().Ref(), "lines"); err != nil || len(refs) > 0 {
		t.Fatal("hidden reference became accessible", refs, err)
	}

}

type rejectGraph struct{}

func (rejectGraph) WriteGraph(_ context.Context, _ access.Principal, g *Graph) (map[Ref]Row, error) {
	_ = g.Root().Assign(map[string]any{"name": "internal attempt"})
	return nil, ErrUnavailable
}
func TestUnconfirmedGraphCommitPreservesCallerDraft(t *testing.T) {
	g, err := NewGraph(paymentCatalog(t), "Payment", Row{})
	if err != nil {
		t.Fatal(err)
	}
	_ = g.Root().Assign(map[string]any{"name": "retry me"})
	if err = g.Save(t.Context(), access.Principal{}, rejectGraph{}); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
	if g.Root().Version() != 0 || g.Root().Current()["name"] != "retry me" {
		t.Fatal("failed commit mutated the caller's draft")
	}
}

func TestGraphRevertDiscardsDraftsAndMembershipEdits(t *testing.T) {
	g, err := NewGraph(paymentCatalog(t), "Payment", Row{ID: NewID(), Version: 2})
	if err != nil {
		t.Fatal(err)
	}
	line, err := g.Track("Line", Row{ID: NewID(), Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := g.Draft("Line")
	if err != nil {
		t.Fatal(err)
	}
	root := g.Root().Ref()
	for _, target := range []Ref{line.Ref(), fresh.Ref()} {
		if err = g.EditMembership(root, "lines", target, true); err != nil {
			t.Fatal(err)
		}
		if changed, err := g.FieldChanged(target, "payment"); err != nil || !changed {
			t.Fatal("inverse change unavailable", changed, err)
		}
	}
	if len(g.MembershipEdits()) != 2 || len(g.Root().Assignments()) > 0 {
		t.Fatal("incremental update replaced unloaded membership")
	}
	g.Revert()
	if _, ok := g.Lookup(fresh.Ref()); ok {
		t.Fatal("retained discarded draft")
	}
	if len(g.Records()) != 2 || len(g.MembershipEdits()) != 0 {
		t.Fatal("undo lost loaded records or retained changes")
	}
	if changed, err := g.FieldChanged(line.Ref(), "payment"); err != nil || changed {
		t.Fatal("inverse change survived undo", changed, err)
	}
}

func TestGraphSingleMembershipComposesWithReplacement(t *testing.T) {
	c := paymentCatalog(t)
	for _, hasOriginal := range []bool{false, true} {
		a := Ref{"Payment", NewID()}
		b := Ref{"Payment", NewID()}
		values := map[string]any{}
		if hasOriginal {
			values["paymentId"] = a.ID
		}
		line := Row{ID: NewID(), Version: 1, Values: values}
		for _, replace := range []bool{false, true} {
			g, err := NewGraph(c, "Line", line)
			if err != nil {
				t.Fatal(err)
			}
			for _, ref := range []Ref{a, b} {
				var related map[string]any
				if ref == a && hasOriginal {
					related = map[string]any{"lines": []any{map[string]any{"id": line.ID}}}
				}
				if _, err := g.Track(ref.Object, Row{ID: ref.ID, Version: 1, Values: related}); err != nil {
					t.Fatal(err)
				}
			}
			ref := g.Root().Ref()
			if replace {
				err = g.SetLinks(ref, "payment", b)
			} else {
				err = g.EditMembership(ref, "payment", b, true)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err = g.EditMembership(ref, "payment", b, false); err != nil {
				t.Fatal(err)
			}
			for _, ep := range []struct {
				ref   Ref
				field string
			}{{ref, "payment"}, {a, "lines"}, {b, "lines"}} {
				if got, err := g.Links(ep.ref, ep.field); err != nil || len(got) != 0 {
					t.Fatalf("original=%v replacement=%v endpoint=%v: %v, %v", hasOriginal, replace, ep, got, err)
				}
			}
		}
	}
}

func TestGraphEditsAssignedInverseWithoutLosingOtherMembers(t *testing.T) {
	g, err := NewGraph(paymentCatalog(t), "Payment", Row{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := g.Draft("Payment")
	if err != nil {
		t.Fatal(err)
	}
	line, err := g.Draft("Line")
	if err != nil {
		t.Fatal(err)
	}
	first, child := g.Root().Ref(), line.Ref()
	sibling := Ref{"Line", NewID()}
	if err := g.SetLinks(first, "lines", sibling, child); err != nil {
		t.Fatal(err)
	}
	if err := g.SetLinks(second.Ref(), "lines"); err != nil {
		t.Fatal(err)
	}
	if err := g.EditMembership(child, "payment", second.Ref(), true); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		ref   Ref
		field string
		want  Ref
	}{
		{first, "lines", sibling},
		{second.Ref(), "lines", child},
		{child, "payment", second.Ref()},
	} {
		if got, err := g.Links(tc.ref, tc.field); err != nil || !slices.Equal(got, []Ref{tc.want}) {
			t.Errorf("%v.%s = %v, %v", tc.ref, tc.field, got, err)
		}
	}
}

func TestGraphReplacementSupersedesEarlierOppositeEdit(t *testing.T) {
	g, err := NewGraph(paymentCatalog(t), "Payment", Row{ID: NewID(), Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	line, err := g.Track("Line", Row{ID: NewID(), Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	root, child := g.Root().Ref(), line.Ref()
	if err := g.EditMembership(child, "payment", root, false); err != nil {
		t.Fatal(err)
	}
	if err := g.SetLinks(root, "lines", child); err != nil {
		t.Fatal(err)
	}
	if got, err := g.Links(child, "payment"); err != nil || !slices.Equal(got, []Ref{root}) {
		t.Fatalf("later replacement lost: %v, %v", got, err)
	}
}

func TestRelatedLimitRemainsIndependent(t *testing.T) {
	c := paymentCatalog(t)
	g, err := NewGraph(c, "Payment", Row{})
	if err != nil {
		t.Fatal(err)
	}
	for range 127 {
		if _, err := g.Draft("Line"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := g.Draft("Line"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ordinary graph admitted 128 related nodes: %v", err)
	}
}

func TestPolymorphicInverseDraftMove(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Order.json":   {Data: []byte(`{"fields":{"positions":{"type":"relation_many"}},"relations":{"positions":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Project.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":    {Data: []byte(`{"fields":{"owner":{"type":"parent"}},"relations":{"owner":{"targets":["Order","Project"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	g, err := NewGraph(c, "Order", Row{})
	if err != nil {
		t.Fatal(err)
	}
	item, err := g.Draft("Item")
	if err != nil {
		t.Fatal(err)
	}
	project, err := g.Draft("Project")
	if err != nil {
		t.Fatal(err)
	}
	order := g.Root().Ref()
	if err = g.SetLinks(order, "positions", item.Ref()); err != nil {
		t.Fatal(err)
	}
	if err = g.SetLinks(project.Ref(), "items"); err != nil {
		t.Fatal(err)
	}
	if got, err := g.Links(item.Ref(), "owner"); err != nil || !slices.Equal(got, []Ref{order}) {
		t.Fatal("missing prefilled order", got, err)
	}
	if err = g.EditMembership(item.Ref(), "owner", project.Ref(), true); err != nil {
		t.Fatal(err)
	}
	if got, err := g.Links(project.Ref(), "items"); err != nil || !slices.Equal(got, []Ref{item.Ref()}) {
		t.Fatal("missing project item", got, err)
	}
	if got, err := g.Links(order, "positions"); err != nil || len(got) != 0 {
		t.Fatal("stale order item", got, err)
	}
}
