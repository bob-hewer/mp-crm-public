package postgres

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

// Keep the picker, draft preview and commit on the exact same published tree.
// Testing the SQL and rule executors separately can miss input binding errors.
func TestCandidateRuleParity(t *testing.T) {
	const personID = "1eaa6e66-fffe-4297-8403-88dcce460ea2"
	const has = `{"field":"members","op":"has","value":"` + personID + `"}`
	const count = `{"expr":"COUNT({members})","op":"gt","value":"0"}`
	const missing = `{"field":"owner:Company.name","op":"isNull"}`
	const notMissing = `{"op":"not","args":[` + missing + `]}`
	const noChildren = `{"expr":"COUNT({owner:Company.children})","op":"eq","value":"0"}`
	for _, tc := range []struct {
		name, condition string
		matches         bool
	}{
		{"match_type", `{"field":"ownerParentType","op":"oneOf","value":["Person","Company"]}`, true},
		{"exclude_type", `{"field":"ownerParentType","op":"eq","value":"Company"}`, false},
		{"nested_count_and_member", `{"op":"and","args":[` + count + `,{"op":"or","args":[` + missing + `,` + has + `]}]}`, true},
		{"member_and_count", has + "," + count, true},
		{"count_and_member", count + "," + has, true},
		{"wrong_type_is_not_blank", missing, false},
		{"wrong_type_is_not_present", notMissing, false},
		{"wrong_type_is_not_empty", noChildren, false},
		{"independent_branch", `{"op":"or","args":[` + missing + `,` + has + `]}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			repo, _, p := recordFixture(t, fstest.MapFS{
				"definition/objects/Batch.json":   {Data: []byte(`{"fields":{"offer":{"type":"relation","settings":{"filters":{"Offer":[` + tc.condition + `]}}}},"relations":{"offer":{"targets":["Offer"]}}}`)},
				"definition/objects/Offer.json":   {Data: []byte(`{"fields":{"owner":{"type":"parent"},"members":{"type":"relation_many"}},"relations":{"owner":{"targets":["Company","Person"]},"members":{"targets":["Person"]}}}`)},
				"definition/objects/Company.json": {Data: []byte(`{"fields":{"children":{"type":"relation_many"}},"relations":{"children":{"targets":["Person"]}}}`)},
				"definition/objects/Person.json":  {Data: []byte(`{"fields":{}}`)},
			})
			person, e := repo.Create(ctx, p, "Person", records.Change{ID: personID, Values: map[string]any{"name": "P"}})
			if e != nil {
				t.Fatal(e)
			}
			offer, e := repo.Create(ctx, p, "Offer", records.Change{Values: map[string]any{"name": "offer", "ownerId": person.ID, "ownerParentType": "Person", "members": []any{map[string]any{"id": person.ID}}}})
			if e != nil {
				t.Fatal(e)
			}
			id := records.NewID()
			draft := &records.DraftView{ID: id, Revision: 1, Values: map[string]any{"name": "batch"}}
			page, e := repo.Query(ctx, p, "Offer", records.Query{CandidateField: "offer", Source: &records.QuerySource{Object: "Batch", ID: id, DraftRevision: 1, Draft: draft}})
			if e != nil || (len(page.Items) == 1) != tc.matches {
				t.Fatal(page, e)
			}
			node := records.Node{Object: "Batch", ID: id, Values: map[string]any{"name": "batch", "offerId": offer.ID}}
			issues, e := repo.PreviewDraft(ctx, p, node, nil, map[records.Ref]map[string]any{{Object: "Batch", ID: id}: node.Values})
			if e != nil || tc.matches && len(issues) > 0 || !tc.matches && (len(issues) != 1 || issues[0].Code != "relation_filtered") {
				t.Errorf("preview: %v %v", issues, e)
			}
			_, e = repo.Create(ctx, p, "Batch", records.Change{ID: id, Values: node.Values})
			if !tc.matches {
				expectDynamicIssue(t, e, "offer", "relation_filtered")
			} else if e != nil {
				t.Fatal(e)
			}
		})
	}
}

func TestSourcePolymorphicGuard(t *testing.T) {
	const projected = `{"op":"and","args":[
		{"expr":"COUNTBLANK({items.owner:Company.name})","op":"eq","value":"1"},
		{"field":"items.owner:Company.name","op":"notContains","value":"P"}
	]}`
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Offer.json": {Data: []byte(`{"fields":{
	    "owner":{"type":"parent"},
	    "items":{"type":"relation_many"},
	    "badge":{"type":"short_text","settings":{"rules":{"visible":[` + projected + `]}}}
	},"relations":{"owner":{"targets":["Company","Person"]},"items":{"targets":["Offer"]}}}`)},
		"definition/objects/Company.json": {Data: []byte(`{"fields":{"children":{"type":"relation_many"}},"relations":{"children":{"targets":["Person"]}}}`)},
		"definition/objects/Person.json":  {Data: []byte(`{"fields":{}}`)},
	})
	person := fCreate(t, repo, p, "Person", map[string]any{"name": "P"})
	values := map[string]any{"name": "offer", "ownerId": person.ID, "ownerParentType": "Person"}
	offer := fCreate(t, repo, p, "Offer", values)
	blank := fCreate(t, repo, p, "Offer", map[string]any{"name": "blank"})
	id := records.NewID()
	stored := &records.QuerySource{Object: "Offer", ID: offer.ID}
	draft := &records.QuerySource{Object: "Offer", ID: id, DraftRevision: 1, Draft: &records.DraftView{ID: id, Revision: 1, Values: values}}
	missing := &records.QuerySource{Object: "Offer", ID: blank.ID}
	for _, tc := range []struct {
		filter       string
		wrong, empty int
	}{
		{`{"expr":"{$source.owner:Company.name}","op":"isNull"}`, 0, 2},
		{`{"op":"not","args":[{"field":"name","op":"eq","value":{"source":"owner:Company.name"}}]}`, 0, 2},
		{`{"expr":"COUNT({$source.owner:Company.children})","op":"eq","value":"0"}`, 0, 2},
		{`{"op":"or","args":[{"expr":"{$source.owner:Company.name}","op":"isNull"},{"field":"name","op":"eq","value":"offer"}]}`, 1, 2},
	} {
		for _, source := range []*records.QuerySource{stored, draft, missing} {
			want := tc.wrong
			if source == missing {
				want = tc.empty
			}
			page, err := repo.Query(ctx, p, "Offer", records.Query{Filter: []byte(tc.filter), Source: source})
			if err != nil || len(page.Items) != want {
				t.Errorf("%s (source %+v): got %d, want %d, err=%v", tc.filter, source, len(page.Items), want, err)
			}
		}
	}

	// A mismatched type after the collection hop excludes just that
	// member. Only the missing link contributes a blank.
	parent := map[string]any{"name": "group", "items": []any{map[string]any{"id": offer.ID}, map[string]any{"id": blank.ID}}}
	group := fCreate(t, repo, p, "Offer", parent)
	detail, err := repo.Get(ctx, p, "Offer", group.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Matching the rule flips the default visibility to hidden.
	if visible := detail.RuleStates["badge"].Visible; visible == nil || *visible {
		t.Errorf("wrong projected values in rule: %+v", detail.RuleStates)
	}
	page, err := repo.Query(ctx, p, "Offer", records.Query{Filter: []byte(projected)})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != group.ID {
		t.Errorf("wrong projected values on candidate: %+v %v", page, err)
	}
	for _, source := range []*records.QuerySource{
		{Object: "Offer", ID: group.ID},
		{Object: "Offer", ID: id, DraftRevision: 1, Draft: &records.DraftView{ID: id, Revision: 1, Values: parent}},
	} {
		page, err := repo.Query(ctx, p, "Offer", records.Query{Source: source, Filter: []byte(`{"expr":"COUNTBLANK({$source.items.owner:Company.name})","op":"eq","value":"1"}`)})
		if err != nil || len(page.Items) != 3 {
			t.Errorf("wrong COUNTBLANK on source %+v: %+v %v", source, page, err)
		}
	}
}
