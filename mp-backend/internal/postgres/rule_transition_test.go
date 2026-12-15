package postgres

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

// Publishing a stricter rule must not turn every autosave into a forced repair.
// Editing a shared input checks both rules even if the old stage matched too.
func TestRuleTransitionAfterPublication(t *testing.T) {
	ctx := t.Context()
	type data = map[string]any
	files := func(rules string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"fields":{
			"stage":{"type":"enum","settings":{"options":["queue","work","review"]}},
			"total":{"type":"integer"},` + rules + `}}`)}}
	}
	repo, _, p := aclRecordFixture(t, files(`"balance":{"type":"integer"},"folder":{"type":"short_text"},"code":{"type":"short_text"}`))
	create := func(stage string) records.Row {
		return fCreate(t, repo.RecordRepository, p, "Order", data{"name": "old", "total": 100, "balance": 100, "stage": stage})
	}
	old, queued, back, folderFirst := create("work"), create("queue"), create("work"), create("work")
	cat, err := metadata.Load(resources.Factory(), files(`
		"balance":{"type":"integer","settings":{"rules":{"validation":{"invalidWhen":[{"field":"stage","op":"oneOf","value":["work","review"]},{"field":"balance","op":"eq","value":{"field":"total"}}],"message":"Prepayment required"}}}},
		"folder":{"type":"short_text","settings":{"rules":{"required":[{"field":"stage","op":"oneOf","value":["work","review"]}]}}},
		"code":{"type":"short_text","settings":{"required":true}}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.service.PublishCatalog(ctx, cat, false); err != nil {
		t.Fatal(err)
	}
	repo.catalog = cat
	repo.service.PrepareRecordModel(cat)
	check := func(t *testing.T, issues []records.FieldError, want ...string) {
		t.Helper()
		got := map[string]bool{}
		for _, i := range issues {
			got[i.Field+"."+i.Code] = true
		}
		if len(issues) != len(want) {
			t.Fatalf("got %+v, want %v", issues, want)
		}
		for _, key := range want {
			if !got[key] {
				t.Fatal(issues, want)
			}
		}
	}
	patch := func(row records.Row, values data) (records.Row, error) {
		return repo.Update(ctx, p, "Order", row.ID, records.Change{Version: row.Version, Values: values})
	}
	const folder = "folder.required"
	const balance = "balance.invalid_when"
	const code = "code.required"
	get := func(t *testing.T, row records.Row) records.Row {
		t.Helper()
		saved, e := repo.Get(ctx, p, "Order", row.ID)
		if e != nil || saved.Version != row.Version {
			t.Fatal(saved, e)
		}
		return saved
	}
	t.Run("atomic batch", func(t *testing.T) {
		cmd := records.BatchCommand{Action: "update", Mode: "atomic", Items: []records.VersionedID{{ID: old.ID, Version: old.Version}, {ID: queued.ID, Version: queued.Version}}, Values: data{"stage": "review"}}
		_, e := repo.ApplyBatch(ctx, p, "Order", cmd)
		byRecord := map[string][]records.FieldError{}
		for _, issue := range records.ValidationIssues(e) {
			if len(issue.CausedBy) != 1 || issue.CausedBy[0].ID != issue.ID {
				t.Fatal(issue)
			}
			byRecord[issue.ID] = append(byRecord[issue.ID], issue)
		}
		for _, row := range []records.Row{old, queued} {
			check(t, byRecord[row.ID], folder, balance)
			get(t, row)
		}
	})
	t.Run("historical", func(t *testing.T) {
		check(t, get(t, old).Warnings, code, folder, balance)
		next, e := patch(old, data{"name": "renamed"})
		if e != nil {
			t.Fatal(e)
		}
		check(t, next.Warnings, code, folder, balance)
		_, e = patch(next, data{"folder": nil})
		expectDynamicIssue(t, e, "folder", "required")
		_, e = patch(next, data{"code": nil})
		expectDynamicIssue(t, e, "code", "required")
		get(t, next)
	})
	t.Run("both constraints and atomic retry", func(t *testing.T) {
		for _, row := range []records.Row{queued, back} {
			_, e := patch(row, data{"stage": "review"})
			issues := records.ValidationIssues(e)
			check(t, issues, folder, balance)
			for _, i := range issues {
				if i.ID != row.ID || len(i.CausedBy) != 1 || i.CausedBy[0].Field != "stage" {
					t.Fatal(i)
				}
			}
			get(t, row)
			paid, e := patch(row, data{"balance": 70})
			if e != nil {
				t.Fatal(e)
			}
			_, e = patch(paid, data{"stage": "review"})
			check(t, records.ValidationIssues(e), folder)
			ready, e := patch(paid, data{"stage": "review", "folder": "Project"})
			if e != nil || ready.Values["stage"] != "review" || ready.Version != paid.Version+1 {
				t.Fatal(ready, e)
			}
			check(t, ready.Warnings, code)
		}
	})
	t.Run("independent repairs and leaving stage", func(t *testing.T) {
		row, e := patch(folderFirst, data{"folder": "Project"})
		if e != nil {
			t.Fatal(e)
		}
		check(t, row.Warnings, code, balance)
		row, e = patch(row, data{"stage": "queue", "folder": nil})
		if e != nil {
			t.Fatal(e)
		}
		check(t, row.Warnings, code)
	})
}

func TestRuleTransitionCalculatedAndLinkedInputs(t *testing.T) {
	ctx := t.Context()
	type data = map[string]any
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Job.json": {Data: []byte(`{"fields":{
		  "qty":{"type":"integer"},
		  "amount":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * 2"}}},
		  "cost":{"type":"expression","settings":{"expressionTemplate":{"source":"{amount} + 1"}}},
		  "invoice":{"type":"short_text","settings":{"rules":{"required":[{"field":"cost","op":"gt","value":"5"}]}}},
		  "customer":{"type":"relation"},
		  "address":{"type":"short_text","settings":{"rules":{"required":[{"field":"customer.active","op":"eq","value":true}]}}}
		},"relations":{"customer":{"targets":["Customer"]}}}`)},
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{"active":{"type":"boolean"}}}`)},
	})
	a := fCreate(t, r, p, "Customer", data{"name": "A", "active": false})
	b := fCreate(t, r, p, "Customer", data{"name": "B", "active": true})
	row := fCreate(t, r, p, "Job", data{"name": "J", "qty": 1, "customerId": a.ID})
	_, e := r.Update(ctx, p, "Job", row.ID, records.Change{Version: row.Version, Values: data{"qty": 4, "customerId": b.ID}})
	issues := records.ValidationIssues(e)
	if len(issues) != 2 {
		t.Fatal(issues, e)
	}
	for _, issue := range issues {
		if len(issue.CausedBy) != 1 || issue.CausedBy[0].Field != map[string]string{"invoice": "qty", "address": "customer"}[issue.Field] {
			t.Fatal(issue)
		}
	}
	_, e = r.Update(ctx, p, "Job", row.ID, records.Change{Version: row.Version, Values: data{"customerId": a.ID}, Related: []records.Node{{Object: "Customer", ID: a.ID, Version: a.Version, Values: data{"active": true}}}})
	expectDynamicIssue(t, e, "address", "required")
	var found bool
	for _, cause := range records.ValidationIssues(e)[0].CausedBy {
		if cause.ID == a.ID && cause.Field == "active" {
			found = true
		}
	}
	if !found {
		t.Fatal("missing submitted change of the customer", e, records.ValidationIssues(e))
	}
	if stored, err := r.Get(ctx, p, "Customer", a.ID); err != nil || stored.Values["active"] != false {
		t.Fatal(stored, err)
	}
}

func TestRuleTransitionViaInverse(t *testing.T) {
	ctx := t.Context()
	type data = map[string]any
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Folder.json": {Data: []byte(`{"fields":{
		  "closed":{"type":"boolean"},
		  "items":{"type":"relation_many","settings":{"rules":{"required":[{"field":"closed","op":"eq","value":true}]}}}
		},"relations":{"items":{"targets":["Item"],"inverseOf":"folder"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{"folder":{"type":"relation"}},"relations":{"folder":{"targets":["Folder"]}}}`)},
	})
	f := fCreate(t, r, p, "Folder", data{"name": "F", "closed": false})
	item := fCreate(t, r, p, "Item", data{"name": "I", "folderId": f.ID})
	stored, err := r.Get(ctx, p, "Folder", f.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = r.Update(ctx, p, "Folder", f.ID, records.Change{Version: stored.Version, Values: data{"closed": true}}); err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Item", item.ID, records.Change{Version: item.Version, Values: data{"folderId": nil}})
	expectDynamicIssue(t, err, "items", "required")
	issue := records.ValidationIssues(err)[0]
	if issue.ID != f.ID || len(issue.CausedBy) != 1 || issue.CausedBy[0].ID != item.ID || issue.CausedBy[0].Field != "folder" {
		t.Fatal(issue)
	}
	second := fCreate(t, r, p, "Item", data{"name": "II", "folderId": f.ID})
	cmd := records.BatchCommand{Action: "update", Mode: "atomic", Items: []records.VersionedID{{ID: item.ID, Version: item.Version}, {ID: second.ID, Version: second.Version}}, Values: data{"folderId": nil}}
	_, err = r.ApplyBatch(ctx, p, "Item", cmd)
	expectDynamicIssue(t, err, "items", "required")
	issue = records.ValidationIssues(err)[0]
	if issue.ID != f.ID || len(issue.CausedBy) != 2 || issue.CausedBy[0].ID == issue.CausedBy[1].ID {
		t.Fatal("both submitted removals must be identified", issue)
	}
}

func TestRestoreNewRequiredScalar(t *testing.T) {
	ctx := t.Context()
	defs := func(required string) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"fields":{
			"code":{"type":"short_text","settings":{"required":` + required + `}},
			"city":{"type":"short_text","settings":{"required":` + required + `}}
		}}`)}}
	}
	repo, _, p := aclRecordFixture(t, defs("false"))
	missing := fCreate(t, repo.RecordRepository, p, "Order", map[string]any{"name": "empty", "city": "Lyon"})
	both := fCreate(t, repo.RecordRepository, p, "Order", map[string]any{"name": "both"})
	good := fCreate(t, repo.RecordRepository, p, "Order", map[string]any{"name": "good", "code": "A", "city": "Paris"})
	for _, row := range []records.Row{missing, both, good} {
		if err := repo.Archive(ctx, p, "Order", row.ID, row.Version); err != nil {
			t.Fatal(err)
		}
	}
	next, err := metadata.Load(resources.Factory(), defs("true"))
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.service.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	repo.catalog = next
	repo.service.PrepareRecordModel(next)
	_, err = repo.Restore(ctx, p, "Order", missing.ID, missing.Version+1)
	expectDynamicIssue(t, err, "code", "required")
	_, err = repo.PreviewLifecycle(ctx, p, "Order", missing.ID, "restore", missing.Version+1)
	expectDynamicIssue(t, err, "code", "required")
	_, err = repo.PreviewLifecycleWithValues(ctx, p, "Order", both.ID, "restore", both.Version+1, map[string]any{"code": "C"})
	expectDynamicIssue(t, err, "city", "required")
	if issue := records.ValidationIssues(err)[0]; issue.ID != both.ID || issue.Object != "Order" {
		t.Fatal("the form cannot address the next required field", issue)
	}
	corrections := map[string]any{"code": "C", "city": "Brest"}
	if row, err := repo.RestoreWithValues(ctx, p, "Order", both.ID, both.Version+1, corrections); err != nil ||
		row.Values["city"] != "Brest" || row.Values["code"] != "C" || row.Version != both.Version+2 {
		t.Fatal("restore after correcting both fields", row, err)
	}
	preview, err := repo.PreviewLifecycleWithValues(ctx, p, "Order", missing.ID, "restore", missing.Version+1, map[string]any{"code": "B"})
	if err != nil || preview.Total != 1 || preview.Counts["Order"] != 1 {
		t.Fatal("restore preview with correction", preview, err)
	}
	if got, err := repo.GetTrash(ctx, p, "Order", missing.ID); err != nil || got.Version != missing.Version+1 || got.Values["code"] != nil {
		t.Fatal("rejected restore or preview changed the row", got, err)
	}
	if got, err := repo.Restore(ctx, p, "Order", good.ID, good.Version+1); err != nil || got.Values["code"] != "A" {
		t.Fatal(got, err)
	}
	if got, err := repo.RestoreWithValues(ctx, p, "Order", missing.ID, missing.Version+1, map[string]any{"code": "B"}); err != nil || got.Version != missing.Version+2 || got.Values["code"] != "B" || len(got.Warnings) != 0 {
		t.Fatal("restore with correction", got, err)
	}
}
