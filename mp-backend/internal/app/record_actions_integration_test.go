package app

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/records"
)

func checkRecordActions(t *testing.T, client recordHTTPFixture, groupID int64) {
	t.Helper()
	type body = map[string]any
	path := client.recordsPath("BatchItem")
	for _, suffix := range []string{"", "/trash"} {
		var page struct{ Limit int }
		client.call("GET", path+suffix, nil, 200, &page)
		if page.Limit != 50 {
			t.Fatalf("%s default %d", suffix, page.Limit)
		}
		client.call("GET", path+suffix+"?limit=200", nil, 200, &page)
		if page.Limit != 200 {
			t.Fatalf("%s limit %d", suffix, page.Limit)
		}
		client.call("GET", path+suffix+"?limit=201", nil, 400, nil)
	}
	for _, limit := range []int{200, 201} {
		want := 200
		if limit == 201 {
			want = 400
		}
		client.call("POST", path+"/query", body{"limit": limit}, want, nil)
		client.call("POST", strings.TrimSuffix(client.recordsPath(""), "/records/")+"/search", body{"search": "example", "limit": limit}, want, nil)
		ids := make([]string, limit)
		for i := range ids {
			ids[i] = records.NewID()
		}
		client.call("POST", path+"/capabilities", body{"ids": ids}, want, nil)
		if limit == 200 {
			want = 201
		}
		client.call("POST", path+"/selections", body{"exclude": ids}, want, nil)
	}
	var catalog struct {
		Revision string
		Items    []struct {
			Object  string
			Actions []string
		}
	}
	client.call("GET", strings.TrimSuffix(client.recordsPath(""), "/"), nil, 200, &catalog)
	found := false
	for _, item := range catalog.Items {
		if item.Object == "BatchItem" {
			found = slices.Contains(item.Actions, "create")
		}
	}
	if !found || catalog.Revision == "" {
		t.Fatal(catalog)
	}
	// Inspect the wire format so an omitted false boolean cannot pass the test.
	var schema struct {
		Indexes         map[string]any
		UniqueSets      [][]string
		Fields          map[string]records.FieldDescription
		DuplicateFields []string
	}
	client.call("GET", path+"/schema", nil, 200, &schema)
	if !reflect.DeepEqual(schema.Indexes, batchItemIndexes(groupID, "position")) || schema.DuplicateFields != nil || schema.UniqueSets != nil || schema.Fields["phone"].Settings["unique"] != nil {
		t.Fatal(schema)
	}
	var row records.Row
	client.call("POST", path, body{"values": body{"name": "pass two", "phone": "+79991234567", "position": 1}}, 201, &row)
	var caps struct {
		Items []struct {
			ID      string
			Actions []string
			Version int64
		}
	}
	client.call("POST", path+"/capabilities", body{"ids": []string{row.ID, records.NewID()}}, 200, &caps)
	if len(caps.Items) != 1 || caps.Items[0].ID != row.ID || caps.Items[0].Version != row.Version || !slices.Contains(caps.Items[0].Actions, "delete") {
		t.Fatal(caps)
	}
	var sel struct {
		Token string
		Count int
	}
	client.call("POST", path+"/selections", body{"filter": body{"op": "eq", "field": "name", "value": "pass two"}}, 201, &sel)
	if sel.Count != 1 || !records.ValidID(sel.Token) {
		t.Fatal(sel)
	}
	edit := body{"action": "update", "mode": "atomic", "token": sel.Token, "values": body{"name": "done"}}
	replay := client
	replay.idempotencyKey = records.NewID()
	var report struct {
		Processed int
		State     string
	}
	for range 2 {
		replay.call("POST", path+"/bulk", edit, 200, &report)
	}
	if report.Processed != 1 || report.State != "succeeded" {
		t.Fatal(report)
	}
	row = client.get("BatchItem", row.ID)
	if row.Values["name"] != "done" || row.Version != 2 {
		t.Fatal(row)
	}
	for _, invalid := range []body{
		{"mode": "atomic", "action": "delete", "token": sel.Token, "items": []body{{"id": row.ID, "version": row.Version}}},
		{"mode": "atomic", "action": "update", "items": []body{{"id": row.ID, "version": row.Version}}},
		{"mode": "atomic", "action": "delete", "items": []body{{"id": row.ID, "version": row.Version, "ignored": true}}},
		{"mode": "atomic", "action": "delete", "items": []body{{"id": row.ID, "version": row.Version}}, "confirm": true},
		{"mode": "atomic", "action": "purge", "token": sel.Token},
		{"mode": "chunked", "action": "delete", "token": nil},
	} {
		client.call("POST", path+"/bulk", invalid, 400, nil)
	}
	client.call("POST", path+"/selections", body{"limit": 1}, 400, nil)
	client.call("POST", path+"/capabilities", body{"ids": []string{row.ID, row.ID}}, 400, nil)
	client.call("POST", path+"/bulk", body{"action": "delete", "mode": "atomic", "items": []body{{"id": row.ID, "version": row.Version}}}, 200, nil)
	var trash struct{ Items []records.TrashedRow }
	client.call("GET", path+"/trash", nil, 200, &trash)
	i := slices.IndexFunc(trash.Items, func(v records.TrashedRow) bool { return v.ID == row.ID })
	if i < 0 || trash.Items[i].DeletedAt.IsZero() {
		t.Fatal(trash)
	}
	version := trash.Items[i].Version
	url := path + "/trash/" + row.ID
	client.call("GET", url, nil, 200, nil)
	client.call("POST", url+"/purge", body{"version": version}, 400, nil)
	for _, invalid := range []body{{}, {"confirm": false}, {"confirm": 1}, {"confirm": true, "force": true}} {
		client.call("POST", path+"/trash/empty", invalid, 400, nil)
	}
	if client.key == "" {
		var taken records.Row
		client.call("POST", path, body{"values": body{"name": "replacement", "phone": " +79991234567 "}}, 201, &taken)
		var failure struct{ Error string }
		client.call("POST", url+"/restore", body{"version": version}, 409, &failure)
		if failure.Error != "record_restore_unique_conflict" {
			t.Fatal(failure)
		}
		client.call("PATCH", path+"/"+taken.ID, body{"version": taken.Version, "values": body{"phone": nil}}, 200, nil)
		client.call("POST", url+"/restore", body{"version": version}, 200, &row)
		client.call("POST", path+"/"+row.ID+"/archive", body{"version": row.Version}, 204, nil)
		client.call("POST", url+"/purge", body{"version": row.Version + 1, "confirm": true}, 204, nil)
		client.call("GET", url, nil, 404, nil)
		var cleared records.BatchResult
		client.call("POST", path+"/trash/empty", body{"confirm": true}, 200, &cleared)
		if cleared.State != "succeeded" || cleared.Total != 0 || cleared.JobID != "" {
			t.Fatal(cleared)
		}
	} else {
		client.call("POST", path+"/trash/empty", body{"confirm": true}, 403, nil)
		client.call("POST", url+"/purge", body{"version": version, "confirm": true}, 403, nil)
	}
	var view struct {
		ID      string
		Version int64
	}
	client.call("POST", path+"/views", body{"scope": "personal", "name": "Mine", "columns": []body{{"field": "name", "width": 240}}}, 201, &view)
	if view.Version != 1 || !records.ValidID(view.ID) {
		t.Fatal(view)
	}
	client.call("PUT", path+"/views/preferences", body{"version": 0, "favorites": []string{view.ID}, "defaultId": view.ID}, 200, nil)
	var views records.ViewList
	client.call("GET", path+"/views", nil, 200, &views)
	if len(views.Items) != 1 || views.Preferences.DefaultID != view.ID {
		t.Fatal(views)
	}
	client.call("DELETE", path+"/views/"+view.ID+"?version=1", nil, 204, nil)
}

func checkQueuedRecordUpdate(t *testing.T, ctx context.Context, admin recordHTTPFixture) {
	t.Helper()
	type body = map[string]any
	path := admin.recordsPath("JobSample")
	var row records.Row
	admin.call("POST", path, body{"values": body{"name": "pending"}}, 201, &row)
	command := body{"mode": "chunked", "action": "update", "values": body{"name": "ready"}, "items": []body{{"id": row.ID, "version": row.Version}}}
	submit := admin
	submit.idempotencyKey = records.NewID()
	var receipt records.BatchResult
	submit.call("POST", path+"/bulk", command, 201, &receipt)
	if receipt.State != "queued" || receipt.Total != 1 || !records.ValidID(receipt.JobID) {
		t.Fatal(receipt)
	}
	awaitRecordJob(t, ctx, admin, path, receipt)
	var replay records.BatchResult
	submit.call("POST", path+"/bulk", command, 201, &replay)
	if replay != receipt {
		t.Fatal(receipt, replay)
	}
	got := admin.get("JobSample", row.ID)
	if got.Values["name"] != "ready" || got.Version != row.Version+1 {
		t.Fatal(got)
	}
	admin.call("POST", path+"/"+row.ID+"/archive", body{"version": got.Version}, 204, nil)
	submit.idempotencyKey = records.NewID()
	var purge records.BatchResult
	submit.call("POST", path+"/trash/empty", body{"confirm": true}, 201, &purge)
	if purge.Action != "purge" || purge.State != "queued" || purge.Total != 1 || !records.ValidID(purge.JobID) {
		t.Fatal(purge)
	}
	awaitRecordJob(t, ctx, admin, path, purge)
	admin.call("GET", path+"/trash/"+row.ID, nil, 404, nil)
}

func awaitRecordJob(t *testing.T, ctx context.Context, admin recordHTTPFixture, path string, receipt records.BatchResult) {
	t.Helper()
	poll := time.NewTicker(35 * time.Millisecond)
	defer poll.Stop()
	for {
		var status records.BatchResult
		admin.call("GET", path+"/bulk/"+receipt.JobID, nil, 200, &status)
		if status.State == "failed" {
			t.Fatal(status)
		}
		if status.State == "succeeded" {
			if status.Processed != 1 || status.Total != 1 || status.Action != receipt.Action {
				t.Fatal(status)
			}
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("record batch did not finish")
		case <-poll.C:
		}
	}
}
