package app

import (
	"reflect"
	"testing"

	"mpcrm/internal/core/records"
)

// Publishing tighter rules leaves the existing work order readable. A change
// between two protected stages still has to satisfy both rules in one write.
func checkConditionalValidation(t *testing.T, web, public recordHTTPFixture) {
	t.Helper()
	web.T, public.T = t, t
	web.idempotencyKey, public.idempotencyKey = "", ""
	const manager = "/api/web/admin/metadata"
	const object = "ServiceOrder"
	type body = map[string]any
	folder := body{"type": "short_text"}
	balance := body{"type": "integer"}
	fields := body{
		"stage":   body{"type": "enum", "settings": body{"options": []string{"queue", "work", "review"}}},
		"folder":  folder,
		"balance": balance,
		"total":   body{"type": "integer"},
	}
	publish := func() {
		t.Helper()
		var catalog struct{ Revision string }
		web.call("GET", manager, nil, 200, &catalog)
		web.call("POST", manager, body{"revision": catalog.Revision, "objects": body{object: body{"fields": fields}}}, 200, nil)
	}
	publish()
	web.grantRole("graphOperator", nil, map[string][]string{object: {"read", "create", "update"}})
	var queued, working records.Row
	create := func(client recordHTTPFixture, stage string, row *records.Row) {
		t.Helper()
		client.call("POST", client.recordsPath(object), body{"values": body{"name": stage, "stage": stage, "total": 100, "balance": 100}}, 201, row)
	}
	create(web, "queue", &queued)
	create(public, "work", &working)
	// The first publication moved the inline choices into a catalog. Reuse
	// its binding when tightening the rules on the other fields.
	var schema records.RecordSchema
	web.call("GET", web.recordsPath(object)+"/schema?fields=stage", nil, 200, &schema)
	source := schema.Fields["stage"].Settings["optionSource"]
	if len(source) == 0 {
		t.Fatal("missing published stage catalog")
	}
	fields["stage"] = body{"type": "enum", "settings": body{"optionSource": source}}
	protected := body{"field": "stage", "op": "oneOf", "value": []string{"work", "review"}}
	folder["settings"] = body{"rules": body{"required": []body{protected}}}
	balance["settings"] = body{"rules": body{"validation": body{
		"invalidWhen": []body{
			protected,
			{"field": "balance", "op": "eq", "value": body{"field": "total"}},
		},
		"message": "Prepayment required",
	}}}
	publish()
	for _, tc := range []struct {
		label  string
		client recordHTTPFixture
		row    records.Row
		target string
	}{{"web", web, queued, "work"}, {"v1", public, working, "review"}} {
		t.Run(tc.label, func(t *testing.T) {
			client := tc.client
			client.T = t
			row := tc.row
			path := client.recordsPath(object) + "/" + row.ID
			reject := func(version int64) []records.FieldError {
				t.Helper()
				issues := client.rejectPatch(path, version, body{"stage": tc.target})
				for _, issue := range issues {
					if issue.Object != object || issue.ID != row.ID || len(issue.CausedBy) != 1 || issue.CausedBy[0] != (records.IssueCause{Object: object, ID: row.ID, Field: "stage", Action: "update"}) {
						t.Fatal(issue)
					}
				}
				return issues
			}
			checkBoth := func(issues []records.FieldError, severity string) {
				t.Helper()
				byField := map[string]records.FieldError{}
				for _, issue := range issues {
					if issue.Severity != severity {
						t.Fatal(issue)
					}
					byField[issue.Field] = issue
				}
				if len(issues) != 2 || byField["folder"].Code != "required" || byField["balance"].Code != "invalid_when" || byField["balance"].Params["message"] != "Prepayment required" {
					t.Fatal(issues)
				}
			}
			checkBoth(reject(row.Version), "error")
			stored := client.get(object, row.ID)
			if stored.Version != row.Version || stored.Values["stage"] != row.Values["stage"] {
				t.Fatal("failed transition persisted", stored)
			}
			if tc.target == "review" {
				checkBoth(stored.Warnings, "warning")
				rename := body{"version": stored.Version, "values": body{"name": "unrelated edit"}}
				client.idempotencyKey = "rename-with-historical-warnings"
				var renamed, replayed records.Row
				client.call("PATCH", path, rename, 200, &renamed)
				client.call("PATCH", path, rename, 200, &replayed)
				client.idempotencyKey = ""
				checkBoth(renamed.Warnings, "warning")
				checkBoth(replayed.Warnings, "warning")
				if replayed.Version != renamed.Version {
					t.Fatal("replay changed the version", replayed)
				}
				stored = renamed
			} else if len(stored.Warnings) != 0 {
				t.Fatal("rolled-back stage left new warnings", stored.Warnings)
			}
			var paid records.Row
			client.call("PATCH", path, body{"version": stored.Version, "values": body{"balance": 80}}, 200, &paid)
			if tc.target == "review" && (len(paid.Warnings) != 1 || paid.Warnings[0].Field != "folder" || paid.Warnings[0].Severity != "warning") {
				t.Fatal("repairing the balance should leave only the folder warning", paid.Warnings)
			}
			issues := reject(paid.Version)
			if len(issues) != 1 || issues[0].Field != "folder" || issues[0].Code != "required" {
				t.Fatal(issues)
			}
			var ready records.Row
			client.call("PATCH", path, body{"version": paid.Version, "values": body{"stage": tc.target, "folder": "Project"}}, 200, &ready)
			if ready.Version != paid.Version+1 || len(ready.Warnings) != 0 || ready.Values["stage"] != tc.target || ready.Values["folder"] != "Project" {
				t.Fatal(ready)
			}
		})
	}
}

func (client recordHTTPFixture) rejectPatch(path string, version int64, values map[string]any) []records.FieldError {
	client.Helper()
	request := map[string]any{"version": version, "values": values}
	var issues []records.FieldError
	if client.key == "" {
		var reply struct {
			Action, Error string
			Issues        []records.FieldError
		}
		client.call("PATCH", path, request, 400, &reply)
		if reply.Error != "validation_failed" || reply.Action != "update" {
			client.Fatal(reply)
		}
		issues = reply.Issues
	} else {
		var reply struct {
			Error struct {
				Action, Code string
				Issues       []records.FieldError
			}
		}
		client.call("PATCH", path, request, 400, &reply)
		if reply.Error.Code != "VALIDATION_FAILED" || reply.Error.Action != "update" {
			client.Fatal(reply)
		}
		issues = reply.Error.Issues
	}
	for _, issue := range issues {
		if issue.Severity != "error" {
			client.Fatal("expected an error on the rejected PATCH", issue)
		}
	}
	return issues
}

func checkPhoneValidation(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	const object = "BatchItem"
	type body = map[string]any
	type problem struct{ Issues []records.FieldError }
	var draft records.DraftView
	collection := web.recordsPath(object) + "/drafts"
	web.call("POST", collection, nil, 201, &draft)
	path := collection + "/" + draft.ID
	contacts := []body{
		{"kind": "email", "value": "sales@example.test", "label": "Sales"},
		{"kind": "phone", "value": "+7999", "label": "Mobile"},
	}
	// The range is unknown, but the length is possible and must not block a save.
	const phone = "+12005550123"
	edit := body{"revision": draft.Revision, "values": body{"name": "Phone test", "phone": "\u0085" + phone + "\u0085", "contacts": contacts}}
	wantContact := []records.FieldError{{
		Object: object, ID: draft.ID, Field: "contacts", Attribute: "contactsValue",
		Path: "/contacts/1/value", Code: "invalid_phone", Severity: "error",
	}}
	for _, request := range []struct{ method, url string }{{"POST", path + "/validate"}, {"PATCH", path}} {
		var rejected problem
		web.call(request.method, request.url, edit, 400, &rejected)
		if !reflect.DeepEqual(rejected.Issues, wantContact) {
			t.Fatalf("%s contact issue: %+v", request.method, rejected.Issues)
		}
	}
	var current records.DraftView
	web.call("GET", path, nil, 200, &current)
	if !reflect.DeepEqual(current, draft) {
		t.Fatal("invalid phone changed the draft", current)
	}
	contacts[1]["value"] = "+77771234567"
	web.call("PATCH", path, edit, 200, &current)
	var saved records.Row
	web.call("POST", path+"/save", body{"revision": current.Revision}, 201, &saved)
	if saved.ID != draft.ID || saved.Values["phone"] != phone || !reflect.DeepEqual(saved.Values["contacts"], []any{contacts[0], contacts[1]}) {
		t.Fatal("saved phone values", saved)
	}

	change := body{"version": saved.Version, "values": body{"phone": "+9991234"}}
	var browser problem
	var integration struct{ Error problem }
	web.call("PATCH", web.recordsPath(object)+"/"+saved.ID, change, 400, &browser)
	public.call("PATCH", public.recordsPath(object)+"/"+saved.ID, change, 400, &integration)
	want := []records.FieldError{{Object: object, ID: saved.ID, Field: "phone", Code: "invalid_phone", Severity: "error"}}
	if !reflect.DeepEqual(browser.Issues, want) || !reflect.DeepEqual(integration.Error.Issues, want) {
		t.Fatal("unknown calling code", browser, integration)
	}
	if got := public.get(object, saved.ID); got.Version != saved.Version || got.Values["phone"] != phone {
		t.Fatal("invalid phone changed the record", got)
	}

	// Narrowing the manual picker must leave saved numbers and v1 writes independent of the menu.
	var snapshot struct {
		Workspace struct {
			Revision int64
			Values   body
		}
	}
	web.call("GET", "/api/web/workspace", nil, 200, &snapshot)
	values := snapshot.Workspace.Values
	values["availableCountries"] = []string{"RU", "KZ"}
	values["defaultCountry"] = "KZ"
	web.call("PUT", "/api/web/admin/workspace", body{"formatVersion": 1, "revision": snapshot.Workspace.Revision, "values": values}, 200, nil)
	snapshot.Workspace.Values = nil
	web.call("GET", "/api/web/workspace", nil, 200, &snapshot)
	if got := snapshot.Workspace.Values; got["defaultCountry"] != "KZ" || !reflect.DeepEqual(got["availableCountries"], []any{"RU", "KZ"}) {
		t.Fatal("saved phone regions", got)
	}
	web.call("PATCH", web.recordsPath(object)+"/"+saved.ID, body{"version": saved.Version, "values": body{"memo": "Follow up"}}, 200, nil)
	updated := public.get(object, saved.ID)
	if updated.Values["phone"] != phone || !reflect.DeepEqual(updated.Values["contacts"], saved.Values["contacts"]) {
		t.Fatal("unrelated edit changed phone values", updated)
	}
	public.call("PATCH", public.recordsPath(object)+"/"+saved.ID, body{"version": updated.Version, "values": body{"phone": "+33123456789"}}, 200, nil)
	if got := web.get(object, saved.ID); got.Values["phone"] != "+33123456789" {
		t.Fatal("valid v1 phone outside the manual selection", got)
	}
}
