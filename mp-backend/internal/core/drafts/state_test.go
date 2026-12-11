package drafts

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func initial() Snapshot {
	id := records.NewID()
	return Snapshot{ID: id, Revision: 1, Root: records.Node{Object: "Payment", ID: id, Values: map[string]any{}}}
}
func TestProposedMergesAssignmentsAcrossTheWholeGraph(t *testing.T) {
	s := initial()
	item := records.NewID()
	other := records.NewID()
	patch := Patch{Values: map[string]any{"name": "new", "tags": []any{"one"}}, Related: []records.Node{{Object: "Line", ID: item, Version: 3, Values: map[string]any{"n": json.Number("9007199254740991")}}, {Object: "Line", ID: other, Values: map[string]any{"name": "keep"}}}}
	first, e := Proposed(s, patch)
	if e != nil {
		t.Fatal(e)
	}
	second, e := Proposed(first, Patch{Values: map[string]any{"name": nil}, Related: []records.Node{{Object: "Line", ID: item, Values: map[string]any{"state": "done"}}}})
	if e != nil {
		t.Fatal(e)
	}
	if s.Revision != 1 || len(s.Root.Values) != 0 || second.Revision != 3 || first.Root.Values["name"] != "new" || second.Root.Values["name"] != nil || len(second.Related) != 2 || second.Related[0].Version != 3 || second.Related[0].Values["n"] != json.Number("9007199254740991") || second.Related[1].Values["name"] != "keep" {
		t.Fatal("merge lost a baseline, identity, value or version")
	}
	second.Root.Values["tags"].([]any)[0] = "bad"
	if patch.Values["tags"].([]any)[0] != "one" || first.Root.Values["tags"].([]any)[0] != "one" {
		t.Fatal("snapshot kept mutable aliases")
	}
}
func TestProposedRefusesIdentityChangesAndCombinedSizeGrowth(t *testing.T) {
	s := initial()
	id := records.NewID()
	a := records.Node{ID: id, Object: "Line", Version: 4, Values: map[string]any{}}
	s, e := Proposed(s, Patch{Related: []records.Node{a}, Values: map[string]any{"first": strings.Repeat("x", MaxGraphBytes/2)}})
	if e != nil {
		t.Fatal(e)
	}
	for _, p := range []Patch{{Related: []records.Node{{ID: id, Object: "Wrong", Values: map[string]any{}}}}, {Related: []records.Node{a, a}}, {Related: []records.Node{{ID: s.ID, Object: "Payment"}}}, {Values: map[string]any{"more": strings.Repeat("x", MaxGraphBytes/2)}}, {Values: map[string]any{"bad": make(chan string)}}} {
		if _, e = Proposed(s, p); !errors.Is(e, records.ErrInvalid) {
			t.Errorf("accepted invalid merge")
		}
	}
	nodes := make([]records.Node, records.MaxRelated)
	for i := range nodes {
		nodes[i] = records.Node{Object: "Line", ID: records.NewID()}
	}
	if _, e = Proposed(s, Patch{Related: nodes}); !errors.Is(e, records.ErrInvalid) {
		t.Fatal("accepted oversized graph")
	}
}

func TestDraftsNeverSerializeNativeObjectsOrCustomMarshalers(t *testing.T) {
	for _, input := range []any{struct{ Secret string }{"should not reach storage"}, []any{map[string]any{"nested": struct{ Password string }{"private"}}}, []byte("token")} {
		_, e := Proposed(initial(), Patch{Values: map[string]any{"anything": input}})
		if !errors.Is(e, records.ErrInvalid) {
			t.Error("accepted a non-JSON input type")
		}
	}
}

func TestRemoveRelatedPreservesOtherMembersAndRejectsAmbiguousEdits(t *testing.T) {
	a, b := records.NewID(), records.NewID()
	first, err := Proposed(initial(), Patch{Related: []records.Node{{Object: "Line", ID: a, Values: map[string]any{"name": "first"}}, {Object: "Line", ID: b, Version: 2}}})
	if err != nil {
		t.Fatal(err)
	}
	next, err := Proposed(first, Patch{RemoveRelated: []string{a}, Values: map[string]any{"lines": []any{map[string]any{"id": b}}}})
	if err != nil || len(next.Related) != 1 || next.Related[0].ID != b || next.Related[0].Version != 2 || len(first.Related) != 2 {
		t.Fatal(next, err)
	}
	for _, change := range []Patch{{RemoveRelated: []string{first.ID}}, {RemoveRelated: []string{records.NewID()}}, {RemoveRelated: []string{b, b}}, {RemoveRelated: []string{a}, Related: []records.Node{{Object: "Line", ID: a}}}} {
		if _, e := Proposed(first, change); !errors.Is(e, records.ErrInvalid) {
			t.Fatal("invalid removal", e)
		}
	}
}

func TestProposedReconcilesOnlyPersistedRelatedVersions(t *testing.T) {
	existing := records.Node{ID: records.NewID(), Object: "Line", Version: 4, Values: map[string]any{"name": "pending"}}
	fresh := records.Node{ID: records.NewID(), Object: "Line"}
	s, err := Proposed(initial(), Patch{Related: []records.Node{existing, fresh}})
	if err != nil {
		t.Fatal(err)
	}
	next, err := Proposed(s, Patch{Related: []records.Node{{ID: existing.ID, Object: existing.Object, Version: 5}}})
	if err != nil || next.Related[0].Version != 5 || next.Related[0].Values["name"] != "pending" || s.Related[0].Version != 4 {
		t.Fatal(next, err)
	}
	fresh.Version = 1
	if _, err := Proposed(s, Patch{Related: []records.Node{fresh}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("draft identity was converted into a persisted row", err)
	}
}
