package app

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/records"
)

// Each transport owns a draft, then the other authorized actor tries its ID.
// Requests use only the last draft revision and the inputs changed by that edit.
func testRecordDraftsOverHTTP(t *testing.T, pool *pgxpool.Pool, web, public recordHTTPFixture) {
	for _, tc := range []struct {
		name         string
		owner, other recordHTTPFixture
	}{{"browser", web, public}, {"bearer", public, web}} {
		t.Run(tc.name, func(t *testing.T) {
			owner, other := tc.owner, tc.other
			owner.T, other.T = t, t
			testRecordDraftLifecycle(t, pool, owner, other)
			testDraftRecoversAfterRelatedVersionConflict(t, owner, other)
		})
	}
}

func testRecordDraftLifecycle(t *testing.T, pool *pgxpool.Pool, owner, other recordHTTPFixture) {
	type obj = map[string]any
	const object = "Tag"
	collection := owner.recordsPath(object) + "/drafts"
	var draft records.DraftView
	owner.call("POST", collection, nil, 201, &draft)
	if !records.ValidID(draft.ID) || draft.Revision < 1 || len(draft.Issues) > 0 {
		t.Fatal("new draft", draft)
	}
	id := draft.ID
	path := collection + "/" + id
	foreign := other.recordsPath(object) + "/drafts/" + id
	childID := records.NewID()
	ordinary := owner.recordsPath(object) + "/" + id
	assertBusinessCount := func(want int) {
		t.Helper()
		var count int
		if e := pool.QueryRow(t.Context(), `SELECT count(*) FROM mpcrm_data.record_identity WHERE id IN ($1,$2)`, id, childID).Scan(&count); e != nil || count != want {
			t.Fatalf("persisted identities: count=%d, want %d, error %v", count, want, e)
		}
	}
	get := func() records.DraftView {
		t.Helper()
		var got records.DraftView
		owner.call("GET", path, nil, 200, &got)
		return got
	}
	unchanged := func() {
		t.Helper()
		if got := get(); !reflect.DeepEqual(got, draft) {
			t.Fatalf("draft changed unexpectedly: got %+v, want %+v", got, draft)
		}
	}
	patch := func(values obj, related ...records.Node) {
		t.Helper()
		body := obj{"revision": draft.Revision, "values": values}
		if len(related) > 0 {
			body["related"] = related
		}
		var next records.DraftView
		owner.call("PATCH", path, body, 200, &next)
		if next.ID != id || next.Revision <= draft.Revision || len(next.Issues) != 0 {
			t.Fatal("successful draft edit", next)
		}
		draft = next
	}
	expectedIssue := func(issues []records.FieldError, field, code string) {
		t.Helper()
		want := records.FieldError{Object: object, ID: id, Field: field, Code: code}
		for _, issue := range issues {
			if reflect.DeepEqual(want, issue) {
				return
			}
		}
		t.Fatalf("no matching %s issue for %s on draft %s: %+v", code, field, id, issues)
	}
	issueCall := func(method, url string, body obj) []records.FieldError {
		t.Helper()
		var top struct{ Issues []records.FieldError }
		var nested struct {
			Error struct{ Issues []records.FieldError }
		}
		if owner.key != "" {
			owner.call(method, url, body, 400, &nested)
			return nested.Error.Issues
		}
		owner.call(method, url, body, 400, &top)
		return top.Issues
	}
	claimKey := func(code string) {
		t.Helper()
		other.call("POST", other.recordsPath(object), obj{"values": obj{"name": "Competing record", "reference": "fixture", "code": code}}, 201, nil)
	}
	rev := func() obj { return obj{"revision": draft.Revision} }
	owner.call("GET", ordinary, nil, 404, nil)
	other.call("GET", foreign, nil, 404, nil)
	other.call("PATCH", foreign, obj{"revision": draft.Revision, "values": obj{"name": "Unauthorized"}}, 404, nil)
	other.call("POST", foreign+"/save", rev(), 404, nil)
	unchanged()

	first := draft.Revision
	offered := "free-" + id
	patch(obj{"code": offered})
	if draft.Values["code"] != offered || len(draft.Values) != 1 {
		t.Fatal("another field was required on blur", draft.Values)
	}
	unchanged()
	// A second new form for the same object and owner is independent. Reloading
	// the first uses its own UUID and never discovers the second draft.
	var separate records.DraftView
	owner.call("POST", collection, nil, 201, &separate)
	if separate.ID == id || len(separate.Values) != 0 || separate.Revision != 1 {
		t.Fatal("new form reused an existing draft", separate)
	}
	separatePath := collection + "/" + separate.ID
	owner.call("PATCH", separatePath, obj{"revision": separate.Revision, "values": obj{"name": "Second form"}}, 200, &separate)
	unchanged()
	owner.call("DELETE", separatePath+"?revision="+fmt.Sprint(separate.Revision), nil, 204, nil)
	owner.call("PATCH", path, obj{"revision": first, "values": obj{"name": "Stale edit"}}, 409, nil)
	unchanged()
	missing := issueCall("POST", path+"/save", rev())
	expectedIssue(missing, "name", "required")
	expectedIssue(missing, "reference", "required")
	unchanged()
	assertBusinessCount(0)

	explicit := issueCall("PATCH", path, obj{"revision": draft.Revision, "values": obj{"name": nil}})
	expectedIssue(explicit, "name", "required")
	unchanged()
	taken := "taken-" + id
	claimKey(taken)
	conflict := issueCall("PATCH", path, obj{"revision": draft.Revision, "values": obj{"code": taken}})
	if len(conflict) != 1 {
		t.Fatalf("unique blur errors: %+v", conflict)
	}
	expectedIssue(conflict, "code", "unique")
	unchanged()

	child := records.Node{Object: "Ticket", ID: childID, Values: obj{"name": "Draft child"}}
	patch(obj{"name": "Draft parent", "reference": "ready", "tickets": []obj{{"id": childID}}}, child)
	if draft.Values["code"] != offered || len(draft.Related) != 1 || draft.Related[0].ID != childID || draft.Related[0].Values["name"] != "Draft child" {
		t.Fatal("draft lost an earlier edit or child", draft)
	}
	unchanged()
	owner.call("GET", ordinary, nil, 404, nil)
	owner.call("GET", owner.recordsPath("Ticket")+"/"+childID, nil, 404, nil)
	assertBusinessCount(0)

	// Passing a blur check does not reserve a unique value.
	claimKey(offered)
	conflict = issueCall("POST", path+"/save", rev())
	expectedIssue(conflict, "code", "unique")
	unchanged()
	assertBusinessCount(0)
	finalCode := "final-" + id
	patch(obj{"code": finalCode})
	// The receipt is written after the whole graph. Reject it in PostgreSQL
	// to exercise rollback outside the mutation callback.
	const receipts = "mpcrm_records.command_replays"
	if _, err := pool.Exec(t.Context(), "ALTER TABLE "+receipts+" ADD CONSTRAINT reject_draft_receipt CHECK (status IS NULL) NOT VALID"); err != nil {
		t.Fatal(err)
	}
	owner.call("POST", path+"/save", rev(), 400, nil)
	assertBusinessCount(0)
	if _, err := pool.Exec(t.Context(), "ALTER TABLE "+receipts+" DROP CONSTRAINT reject_draft_receipt"); err != nil {
		t.Fatal(err)
	}
	unchanged()
	patch(obj{"reference": "edited after receipt rollback"})
	var saved, retry records.Row
	owner.call("POST", path+"/save", rev(), 201, &saved)
	owner.call("POST", path+"/save", rev(), 201, &retry)
	if saved.ID != id || saved.Version < 1 || saved.Values["code"] != finalCode || !reflect.DeepEqual(saved, retry) {
		t.Fatalf("final save/retry: %+v, %+v", saved, retry)
	}
	assertLinks(t, saved, "tickets", map[string]string{childID: "Draft child"})
	other.get(object, id)
	assertLinks(t, other.get("Ticket", childID), "tags", map[string]string{id: "Draft parent"})
	assertBusinessCount(2)

	// Closing without a save leaves neither a resumable draft nor a business row.
	var abandoned records.DraftView
	owner.call("POST", collection, nil, 201, &abandoned)
	addr := collection + "/" + abandoned.ID
	owner.call("DELETE", addr+"?revision="+fmt.Sprint(abandoned.Revision), nil, 204, nil)
	owner.call("GET", addr, nil, 404, nil)
	owner.call("GET", owner.recordsPath(object)+"/"+abandoned.ID, nil, 404, nil)
}

func testDraftRecoversAfterRelatedVersionConflict(t *testing.T, owner, other recordHTTPFixture) {
	type obj = map[string]any
	var ticket records.Row
	other.call("POST", other.recordsPath("Ticket"), obj{"values": obj{"name": "Original"}}, 201, &ticket)
	ticketPath := other.recordsPath("Ticket") + "/" + ticket.ID
	collection := owner.recordsPath("Tag") + "/drafts"
	var draft records.DraftView
	owner.call("POST", collection, nil, 201, &draft)
	path := collection + "/" + draft.ID
	input := obj{"name": "Root input", "reference": "kept", "tickets": []obj{{"id": ticket.ID}}}
	related := records.Node{Object: "Ticket", ID: ticket.ID, Version: ticket.Version, Values: obj{"name": "Related input"}}
	owner.call("PATCH", path, obj{"revision": draft.Revision, "values": input, "related": []records.Node{related}}, 200, &draft)
	var current records.Row
	other.call("PATCH", ticketPath, obj{"version": ticket.Version, "values": obj{"name": "Concurrent update"}}, 200, &current)
	owner.call("POST", path+"/save", obj{"revision": draft.Revision}, 409, nil)
	owner.call("PATCH", path, obj{"revision": draft.Revision, "values": obj{"name": "Still conflicted"}}, 409, nil)

	var got records.DraftView
	owner.call("GET", path, nil, 200, &got)
	conflicts := got.Conflicts
	got.Conflicts = nil
	if !reflect.DeepEqual(got, draft) || len(conflicts) != 1 {
		t.Fatalf("recovered draft = %+v, conflicts = %+v, want %+v with one conflict", got, conflicts, draft)
	}
	conflict := conflicts[0]
	if conflict.Object != related.Object || conflict.ID != related.ID || conflict.ExpectedVersion != ticket.Version || conflict.CurrentVersion != current.Version {
		t.Fatal("wrong version conflict", conflict)
	}
	related.Version, related.Values = current.Version, obj{}
	owner.call("PATCH", path, obj{"revision": draft.Revision, "values": obj{}, "related": []records.Node{related}}, 200, &draft)
	if draft.Related[0].Version != current.Version || draft.Related[0].Values["name"] != "Related input" {
		t.Fatal("reconciliation lost pending input", draft)
	}
	owner.call("POST", path+"/save", obj{"revision": draft.Revision}, 201, nil)
	if row := other.get("Ticket", ticket.ID); row.Values["name"] != "Related input" {
		t.Fatal("explicitly reconciled input not committed", row)
	}
}
