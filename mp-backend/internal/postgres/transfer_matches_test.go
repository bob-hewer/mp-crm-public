package postgres

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func TestImportMatchesPublishedKeysAndIdentities(t *testing.T) {
	ctx := t.Context()
	r, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{
			"settings":{"indexes":{"fields":[{"field":"email","dedup":true},{"field":"name","unique":true}],"groups":[{"id":42,"fields":["region","parent"],"unique":true}]}},
			"fields":{"email":{"type":"email"},"region":{"type":"integer"},"parent":{"type":"relation"}},
			"relations":{"parent":{"targets":["Customer"]}}
		}`)},
	})
	base := r.snapshot().Digest()
	parent := fCreate(t, r, admin, "Customer", map[string]any{"name": "HQ"})
	stored := fCreate(t, r, admin, "Customer", map[string]any{"name": "A", "region": 1, "parentId": parent.ID, "email": "a@example.test"})
	attrs := map[string]any{"name": "A", "region": 1, "parentId": parent.ID, "email": " a@EXAMPLE.TEST "}
	normal, err := r.Duplicates(ctx, admin, "Customer", attrs, "")
	if err != nil || len(normal) != 3 {
		t.Fatal(normal, err)
	}
	attrs["newColumn"] = "not in the published schema"
	rows := []records.Node{
		{Object: "Customer", ID: records.NewID(), Values: attrs},
		{Object: "Customer", ID: parent.ID, Values: map[string]any{"name": "Changed"}},
		{Object: "NewType", ID: records.NewID(), Values: map[string]any{"name": "A"}},
	}
	got, err := r.ImportMatches(ctx, admin, base, rows)
	want := map[string][]records.DuplicateMatch{
		rows[0].ID: normal,
		parent.ID:  {{ID: parent.ID, Version: parent.Version, Fields: []string{}, Unique: true}},
	}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v (%v), want %+v", got, err, want)
	}
	if _, err := r.ImportMatches(ctx, iam.Principal{SubjectID: records.NewID()}, base, rows); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unauthorized preview", err)
	}
	if _, err := r.ImportMatches(ctx, admin, "stale", rows); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal("stale catalog", err)
	}
	page := make([]records.Node, records.MaxRequestRecords)
	for i := range page {
		page[i] = records.Node{Object: "NewType", ID: records.NewID()}
	}
	if m, err := r.ImportMatches(ctx, admin, base, page); err != nil || len(m) != 0 {
		t.Fatal("valid full page", m, err)
	}
	for _, invalid := range [][]records.Node{{rows[0], rows[0]}, append(page, rows[0])} {
		if _, err := r.ImportMatches(ctx, admin, base, invalid); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("invalid source identities", err)
		}
	}
	if err := r.Delete(ctx, admin, "Customer", stored.ID, stored.Version); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{admin.SubjectID, stored.ID} {
		if m, err := r.ImportMatches(ctx, admin, base, []records.Node{{Object: "Customer", ID: id}}); !errors.Is(err, records.ErrConflict) || len(m) != 0 {
			t.Fatal("occupied foreign or trashed identity", m, err)
		}
	}
}

func TestImportRechecksSuggestionsBeforeWriting(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(`{"fields":{"email":{"type":"email"}}}`)}})
	base := r.snapshot().Digest()
	rows := []records.Node{{Object: "Customer", ID: records.NewID(), Values: map[string]any{"name": "New", "email": "a@example.test"}}}
	pages := [][]records.Node{rows}
	check := &records.ImportCheck{Rows: rows}
	var err error
	check.Matches, err = r.ImportMatches(ctx, p, base, rows)
	if err != nil || len(check.Matches) != 0 {
		t.Fatal(check.Matches, err)
	}
	other := fCreate(t, r, p, "Customer", map[string]any{"name": "Existing", "email": "a@example.test"})
	if err := r.ImportRecords(ctx, p, base, pages, check); !errors.Is(err, records.ErrConflict) {
		t.Fatal("new advisory match bypassed preview", err)
	}
	if _, err := r.Get(ctx, p, "Customer", rows[0].ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("conflicting write survived", err)
	}
	check.Matches, err = r.ImportMatches(ctx, p, base, rows)
	if err != nil || len(check.Matches[rows[0].ID]) != 1 {
		t.Fatal(check.Matches, err)
	}
	if _, err := r.Update(ctx, p, "Customer", other.ID, records.Change{Version: other.Version, Values: map[string]any{"name": "Revised"}}); err != nil {
		t.Fatal(err)
	}
	if err := r.ImportRecords(ctx, p, base, nil, check); !errors.Is(err, records.ErrConflict) {
		t.Fatal("reuse-only plan ignored a changed target version", err)
	}
	check.Matches, err = r.ImportMatches(ctx, p, base, rows)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.ImportRecords(ctx, p, base, pages, check); err != nil {
		t.Fatal("explicit create despite an advisory match", err)
	}
}

func TestImportRechecksBeforeAcceptingNewSchema(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	existing := fCreate(t, f.repo, f.actor, "Invoice", map[string]any{"name": "Invoice A", "qty": 1})
	rows := []records.Node{{Object: "Invoice", ID: existing.ID, Values: map[string]any{"name": "Invoice B"}}, {Object: "NewType", ID: records.NewID(), Values: map[string]any{"name": "New"}}}
	changes := map[string]json.RawMessage{"NewType": json.RawMessage(`{}`)}
	candidate, err := f.catalog.PreviewObjects(ctx, f.base, changes)
	if err != nil {
		t.Fatal(err)
	}
	matches, err := f.repo.ImportMatches(ctx, f.actor, f.base, rows)
	if err != nil {
		t.Fatal(err)
	}
	check := &records.ImportCheck{Rows: rows, Matches: matches}
	if _, err := f.repo.Update(ctx, f.actor, "Invoice", existing.ID, records.Change{Version: existing.Version, Values: map[string]any{"qty": 2}}); err != nil {
		t.Fatal(err)
	}
	definitions := transfer.ImportDefinitions{Objects: changes}
	if _, err := f.catalog.SubmitImport(ctx, f.actor, f.base, definitions, nil, check); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale preview accepted during schema publication", err)
	}
	f.verify(t, f.base, false)
	check.Matches, err = f.repo.ImportMatches(ctx, f.actor, f.base, rows)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.catalog.SubmitImport(ctx, f.actor, f.base, definitions, [][]records.Node{rows[1:]}, check); err != nil {
		t.Fatal(err)
	}
	f.verify(t, candidate.Digest(), false)
	if row, err := f.repo.Get(ctx, f.actor, "NewType", rows[1].ID); err != nil || row.Values["name"] != "New" {
		t.Fatal("new record not published with schema", row, err)
	}
}
