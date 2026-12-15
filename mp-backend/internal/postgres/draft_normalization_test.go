package postgres

import (
	"encoding/json"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestNormalizedDraftInputs(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "mail":{"type":"email"},
 "number":{"type":"phone"},
 "stages":{"type":"multi_enum","settings":{"options":["a","b"]}},
 "stageCount":{"type":"expression","settings":{"expressionTemplate":{"source":"COUNT({stages})"}}},
 "note":{"type":"short_text","settings":{"rules":{"required":[{"field":"mail","op":"eq","value":"a@example.test"}]}}},
 "comment":{"type":"short_text","settings":{"rules":{"required":[{"field":"number","op":"eq","value":"+12025550129"}]}}},
 "reason":{"type":"short_text","settings":{"rules":{"required":[{"field":"stageCount","op":"eq","value":"1"}]}}}
 }}`)},
	})
	n := records.Node{ID: records.NewID(), Object: "Proposal", Values: map[string]any{
		"name": "New", "mail": "a@EXAMPLE.TEST", "number": "  +12025550129  ", "stages": []any{"a", "a"}, "note": nil, "comment": nil, "reason": nil,
	}}
	states, err := repo.DraftRuleStates(ctx, p, n, nil)
	if err != nil {
		t.Fatal(err)
	}
	issues, err := repo.PreviewDraft(ctx, p, n, nil, map[records.Ref]map[string]any{{Object: n.Object, ID: n.ID}: n.Values})
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Create(ctx, p, n.Object, records.Change{ID: n.ID, Values: n.Values})
	for _, field := range []string{"note", "comment", "reason"} {
		if required := states[field].Required; required == nil || !*required {
			t.Errorf("%s must be required", field)
		}
		found := false
		for _, e := range issues {
			if e.Field == field && e.Code == "required" {
				found = true
			}
		}
		if !found {
			t.Errorf("missing %s in preview issues: %v", field, issues)
		}
		expectDynamicIssue(t, err, field, "required")
	}
	// An unrelated unfinished edit must not block a single-field preview or
	// suppress normalization of the other assignments.
	partial := records.Node{ID: n.ID, Object: n.Object, Values: map[string]any{
		"mail": n.Values["mail"], "number": "not a phone", "note": nil,
	}}
	states, err = repo.DraftRuleStates(ctx, p, partial, nil)
	if err != nil || states["note"].Required == nil || !*states["note"].Required {
		t.Fatal(states, err)
	}
	ref := records.Ref{Object: partial.Object, ID: partial.ID}
	issues, err = repo.PreviewDraft(ctx, p, partial, nil, map[records.Ref]map[string]any{ref: {"note": nil}})
	if err != nil || len(issues) != 1 || issues[0].Field != "note" || issues[0].Code != "required" {
		t.Fatal(issues, err)
	}
	issues, err = repo.PreviewDraft(ctx, p, partial, nil, map[records.Ref]map[string]any{ref: partial.Values})
	if err != nil || len(issues) != 1 || issues[0].Field != "number" {
		t.Fatal(issues, err)
	}

	if n.Values["mail"] != "a@EXAMPLE.TEST" || n.Values["number"] != "  +12025550129  " || len(n.Values["stages"].([]any)) != 2 {
		t.Fatal("draft input mutated", n.Values)
	}
}

func TestNormalizedDraftQuerySource(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "mail":{"type":"email"},"number":{"type":"phone"},"stages":{"type":"multi_enum","settings":{"options":["a","b"]}},
 "stageCount":{"type":"expression","settings":{"expressionTemplate":{"source":"COUNT({stages})"}}},
 "stageCopy":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"{stageCount}"}}},
 "parent":{"type":"relation"}},"relations":{"parent":{"targets":["Proposal"]}}}`)},
	})
	create := func(values map[string]any) records.Row {
		t.Helper()
		row, err := repo.Create(ctx, p, "Proposal", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	parent := create(map[string]any{"name": "Old", "mail": "old@example.test"})
	target := create(map[string]any{"name": "Match", "mail": "a@example.test", "number": "+12025550129", "stages": []any{"a"}})
	draft := &records.DraftView{ID: records.NewID(), Revision: 1, Values: map[string]any{
		"mail": "a@EXAMPLE.TEST", "number": " +12025550129 ", "stages": []any{"a", "a"}, "parentId": parent.ID,
	}, Related: []records.Node{{Object: "Proposal", ID: parent.ID, Version: parent.Version, Values: map[string]any{"mail": "a@EXAMPLE.TEST"}}}}
	q := records.Query{Source: &records.QuerySource{Object: "Proposal", ID: draft.ID, DraftRevision: 1, Draft: draft}}
	for _, filter := range []string{
		`{"field":"mail","op":"eq","value":{"source":"mail"}}`,
		`{"field":"number","op":"eq","value":{"source":"number"}}`,
		`{"field":"stageCount","op":"eq","value":{"source":"stageCount"}}`,
		`{"field":"stageCopy","op":"eq","value":{"source":"stageCopy"}}`,
		`{"field":"mail","op":"eq","value":{"source":"parent.mail"}}`,
	} {
		q.Filter = json.RawMessage(filter)
		got, err := repo.Query(ctx, p, "Proposal", q)
		if err != nil || len(got.Items) != 1 || got.Items[0].ID != target.ID {
			t.Errorf("%s: %+v %v", filter, got, err)
		}
	}
	if row, err := repo.Get(ctx, p, "Proposal", parent.ID); err != nil || row.Values["mail"] != "old@example.test" {
		t.Fatal(row, err)
	}
}
