package postgres

import (
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestSystemTagAssignments(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{}`)},
		"definition/objects/Request.json":  {Data: []byte(`{}`)},
	})
	field := repo.snapshot().TagField("Proposal")
	if field != "tags" {
		t.Fatal("expected system tags", field)
	}
	catalog, err := repo.SaveTagCatalog(ctx, p, records.TagCatalog{Items: []records.TagOption{
		{Label: "First", Active: true}, {Label: "Second", Active: true}, {Label: "Third", Active: true},
	}})
	if err != nil || len(catalog.Items) != 3 {
		t.Fatal(catalog, err)
	}
	first, second := catalog.Items[0].Key, catalog.Items[1].Key
	row, err := repo.Create(ctx, p, "Proposal", records.Change{Values: map[string]any{
		"name": "One", field: []any{first, second},
	}})
	if err != nil {
		t.Fatal(row, err)
	}
	third := catalog.Items[2].Key
	other, err := repo.Create(ctx, p, "Request", records.Change{Values: map[string]any{"name": "Three", field: []any{third, second, first}}})
	if err != nil {
		t.Fatal(err)
	}
	catalog.Items[0].Active = false
	catalog, err = repo.SaveTagCatalog(ctx, p, catalog)
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		key, code string
	}{
		{"missing", "unknown_option"},
		{second, "duplicate_option"},
		{first, "option_unavailable"},
	} {
		node := records.Node{Object: "Proposal", ID: records.NewID(), Values: map[string]any{
			"name": "Two", field: []any{second, tc.key},
		}}
		ref := records.Ref{Object: node.Object, ID: node.ID}
		selected := map[records.Ref]map[string]any{ref: {"name": "Two"}}
		if issues, err := repo.PreviewDraft(ctx, p, node, nil, selected); err != nil || len(issues) != 0 {
			t.Fatal("an unrelated edit was blocked", issues, err)
		}
		selected[ref] = node.Values
		issues, err := repo.PreviewDraft(ctx, p, node, nil, selected)
		if err != nil || len(issues) != 1 || issues[0].Code != tc.code || issues[0].Path != "/"+field+"/1" {
			t.Fatal("draft", tc.code, issues, err)
		}
		_, err = repo.Create(ctx, p, node.Object, records.Change{ID: node.ID, Values: node.Values})
		issues = records.ValidationIssues(err)
		if len(issues) != 1 || issues[0].Code != tc.code || issues[0].ID != node.ID || issues[0].Field != field {
			t.Fatal("save", tc.code, issues, err)
		}
	}

	// Removing a different item must preserve an already inactive selection.
	ref := records.Ref{Object: "Proposal", ID: row.ID}
	edit := records.Node{Object: ref.Object, ID: ref.ID, Version: row.Version, Values: map[string]any{field: []any{first}}}
	if issues, err := repo.PreviewDraft(ctx, p, edit, nil, map[records.Ref]map[string]any{ref: edit.Values}); err != nil || len(issues) != 0 {
		t.Fatal(issues, err)
	}
	row, err = repo.Update(ctx, p, ref.Object, ref.ID, records.Change{Version: row.Version, Values: edit.Values})
	if tags, _ := row.Values[field].([]any); err != nil || !slices.Equal(tags, []any{first}) {
		t.Fatal(row, err)
	}
	row, err = repo.Update(ctx, p, ref.Object, ref.ID, records.Change{Version: row.Version, Values: map[string]any{field: []any{}}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Update(ctx, p, ref.Object, ref.ID, records.Change{Version: row.Version, Values: edit.Values})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "option_unavailable" {
		t.Fatal("could reassign an inactive tag", err)
	}
	catalog.Items = []records.TagOption{catalog.Items[0], catalog.Items[2]}
	catalog, err = repo.SaveTagCatalog(ctx, p, catalog)
	if err != nil {
		t.Fatal(err)
	}
	current, err := repo.Get(ctx, p, "Request", other.ID)
	stored := []any{third, second, first}
	if values, _ := current.Values[field].([]any); err != nil || current.Version != other.Version || !slices.Equal(values, stored) {
		t.Fatal("catalog deletion rewrote the record", current, err)
	}
	current, err = repo.Update(ctx, p, "Request", current.ID, records.Change{Version: current.Version, Values: map[string]any{"name": "Edited"}})
	if values, _ := current.Values[field].([]any); err != nil || !slices.Equal(values, stored) {
		t.Fatal("unrelated update lost the missing tag", current, err)
	}
	current, err = repo.Update(ctx, p, "Request", current.ID, records.Change{Version: current.Version, Values: map[string]any{field: []any{second, third}}})
	if err != nil {
		t.Fatal("retaining a previously selected key", err)
	}
	_, err = repo.Update(ctx, p, ref.Object, row.ID, records.Change{Version: row.Version, Values: map[string]any{field: []any{second}}})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "unknown_option" {
		t.Fatal("could reassign an absent tag", err)
	}
	catalog.Items = append(catalog.Items, records.TagOption{Key: second, Label: "Restored", Color: "sky", Icon: "star", Active: true})
	if _, err := repo.SaveTagCatalog(ctx, p, catalog); err != nil {
		t.Fatal(err)
	}
	restored, err := repo.Get(ctx, p, "Request", other.ID)
	if tags, _ := restored.Values[field].([]any); err != nil || restored.Version != current.Version || !slices.Equal(tags, []any{second, third}) {
		t.Fatal("restoring the tag must reuse the existing selections", restored, err)
	}
	live, err := repo.TagCatalog(ctx, p)
	if err != nil || len(live.Items) != 3 || live.Items[2].Key != second || live.Items[2].Color != "sky" || live.Items[2].Icon != "star" {
		t.Fatal(live, err)
	}
}
