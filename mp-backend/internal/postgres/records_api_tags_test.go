package postgres

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestPublicRecordTags(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Lead.json": {Data: []byte(`{
			"settings":{"indexes":{"fields":[{"field":"email","unique":true}]}},
			"fields":{"email":{"type":"email"},"parentLead":{"type":"relation"}},
			"relations":{"parentLead":{"targets":["Lead"]}}
		}`)},
	})
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Tag editor", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Tag editor", "key": "tag_editor", "users": []any{map[string]any{"id": key.UserID}},
	})
	grant := func(fields []string) {
		t.Helper()
		var grants []records.RoleGrant
		for _, action := range []string{"read", "create", "update", "relate"} {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all", Fields: fields})
		}
		if err := repo.publishACL(ctx, admin, "Lead", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := repo.SaveTagCatalog(ctx, admin, records.TagCatalog{Items: []records.TagOption{
		{Key: "legacy_key", Label: "Зелёный", Labels: map[string]string{"en": "Green"}, Color: "green", Active: true},
	}}); err != nil {
		t.Fatal(err)
	}
	catalog := func() records.TagCatalog {
		t.Helper()
		current, err := repo.TagCatalog(ctx, admin)
		if err != nil {
			t.Fatal(err)
		}
		return current
	}
	// The production listener strips /api/v1 before passing requests to this router.
	handler := v1.NewRecordRouter(accounts, &recordhttp.Handler{Repository: repo.RecordRepository, Snapshot: repo.snapshot})
	request := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key.Token)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		return res
	}
	call := func(method, path, body string, status int, dest any) {
		t.Helper()
		res := request(method, path, body)
		if res.Code != status || bytes.Contains(res.Body.Bytes(), []byte("legacy_key")) {
			t.Fatalf("%s %s: expected %d without internal tag keys, got %d %s", method, path, status, res.Code, res.Body)
		}
		if dest != nil {
			if err := json.Unmarshal(res.Body.Bytes(), dest); err != nil {
				t.Fatal(err, res.Body)
			}
		}
	}
	check := func(row records.Row, labels ...any) {
		t.Helper()
		if tags, ok := row.Values["tags"].([]any); !ok || !slices.Equal(tags, labels) {
			t.Fatalf("record %s tags = %#v, want %v", row.ID, row.Values["tags"], labels)
		}
	}

	const leads = "/records/Lead"
	const create = `{"values":{"name":"One","email":"one@example.test","tags":" Оранж "}}`
	grant([]string{"name", "email"})
	call("GET", "/tags", "", 403, nil)
	call("POST", leads, create, 403, nil)
	if got := catalog(); len(got.Items) != 1 {
		t.Fatal("forbidden assignment changed the catalog", got)
	}

	grant(nil)
	var first, updated, fetched records.Row
	call("POST", leads, create, 201, &first)
	check(first, "Оранж")
	path := leads + "/" + first.ID
	call("PATCH", path, `{"version":1,"values":{"tags":[" green ","ЗЕЛЁНЫЙ","оранж","Синий","СИНИЙ"]}}`, 200, &updated)
	check(updated, "Зелёный", "Оранж", "Синий")
	call("GET", path, "", 200, &fetched)
	check(fetched, "Зелёный", "Оранж", "Синий")
	var listed records.QueryPage
	call("GET", leads, "", 200, &listed)
	if len(listed.Items) != 1 || listed.Items[0].ID != first.ID {
		t.Fatal("list", listed)
	}
	check(listed.Items[0], "Зелёный", "Оранж", "Синий")

	internal := catalog()
	if len(internal.Items) != 3 || internal.Items[1].Label != "Оранж" || internal.Items[2].Label != "Синий" {
		t.Fatal("catalog after deduplication", internal)
	}
	stored, err := repo.Get(ctx, admin, "Lead", first.ID)
	if err != nil {
		t.Fatal(err)
	}
	check(stored, "legacy_key", internal.Items[1].Key, internal.Items[2].Key)
	var directory struct {
		Items []map[string]any `json:"items"`
	}
	call("GET", "/tags", "", 200, &directory)
	var schema records.RecordSchema
	call("GET", leads+"/schema", "", 200, &schema)
	var options []records.TagOption
	if err := json.Unmarshal(schema.Fields["tags"].Settings["options"], &options); err != nil {
		t.Fatal(err)
	}
	if len(directory.Items) != len(internal.Items) || len(options) != len(internal.Items) {
		t.Fatal("missing public options", directory, options)
	}
	for i, tag := range internal.Items {
		item := directory.Items[i]
		_, hasID := item["id"]
		_, hasKey := item["key"]
		if hasKey || hasID || item["label"] != tag.Label || item["color"] != tag.Color || item["active"] != tag.Active ||
			options[i].Key != tag.Label || options[i].Label != tag.Label {
			t.Fatal("public tag projection", item, options[i])
		}
	}

	var second, upserted records.Row
	call("POST", leads+"/upsert", `{"values":{"name":"Two","email":"two@example.test","tags":"Оранжевый"}}`, 200, &second)
	check(second, "Оранжевый")
	call("POST", leads+"/upsert", `{"values":{"name":"Two","email":"two@example.test","tags":["Синий","оранжевый"]}}`, 200, &upserted)
	if second.ID != upserted.ID || second.ID == first.ID {
		t.Fatal("upsert did not update the matching lead", second, upserted)
	}
	check(upserted, "Синий", "Оранжевый")
	var filtered records.QueryPage
	call("POST", leads+"/query", `{"fields":["tags"],"filter":{"field":"tags","op":"contains","value":"ОРАНЖ"}}`, 200, &filtered)
	if len(filtered.Items) != 1 || filtered.Items[0].ID != first.ID {
		t.Fatal("exact tag filter must exclude the longer name", filtered)
	}
	check(filtered.Items[0], "Зелёный", "Оранж", "Синий")
	var matches records.SearchPage
	call("POST", "/search", `{"tag":"gReEn"}`, 200, &matches)
	if len(matches.Items) != 1 || matches.Items[0].Object != "Lead" || matches.Items[0].Row.ID != first.ID {
		t.Fatal("tag search by translation", matches)
	}
	before := catalog()
	call("POST", leads+"/duplicates", `{"values":{"email":"one@example.test","tags":"Только поиск"}}`, 200, nil)
	var missing records.SearchPage
	call("POST", "/search", `{"tag":"legacy_key"}`, 200, &missing)
	if len(missing.Items) != 0 || catalog().Version != before.Version {
		t.Fatal("unknown name matched an internal key or modified the catalog", missing)
	}

	for _, invalid := range []string{`"  "`, `["New",""]`, `["New",false]`, `{"label":"New"}`} {
		call("PATCH", path, `{"version":2,"values":{"tags":`+invalid+`}}`, 400, nil)
	}
	call("PATCH", path, `{"version":1,"values":{"tags":"Stale"}}`, 409, nil)
	call("POST", leads, `{"values":{"name":"Invalid","email":"bad-address","tags":"Rollback"}}`, 400, nil)
	if got := catalog(); got.Version != before.Version || len(got.Items) != len(before.Items) {
		t.Fatal("failed requests changed the tag catalog", got)
	}

	// A rename or deletion changes subsequent API reads without rewriting
	// existing selections or disclosing the key of a missing catalog entry.
	before.Items[0].Label = "Лайм"
	before.Items = slices.Delete(before.Items, 1, 2)
	before, err = repo.SaveTagCatalog(ctx, admin, before)
	if err != nil {
		t.Fatal(err)
	}
	var renamed records.Row
	call("GET", path, "", 200, &renamed)
	if renamed.Version != updated.Version {
		t.Fatal("catalog edit rewrote the record", renamed)
	}
	check(renamed, "Лайм", "Синий")
	var unchanged, cleared, clearedByNull records.Row
	call("PATCH", path, `{"version":2,"values":{"name":"Renamed"}}`, 200, &unchanged)
	check(unchanged, "Лайм", "Синий")
	call("PATCH", path, `{"version":3,"values":{"tags":[]}}`, 200, &cleared)
	check(cleared)
	call("PATCH", leads+"/"+second.ID, `{"version":2,"values":{"tags":null}}`, 200, &clearedByNull)
	check(clearedByNull)

	// Two independent records should share one spelling and one selection key,
	// regardless of which request publishes the new name first.
	var ready, done sync.WaitGroup
	var responses [2]*httptest.ResponseRecorder
	start := make(chan struct{})
	ready.Add(len(responses))
	for i, label := range []string{"Общий", "ОБЩИЙ"} {
		done.Go(func() {
			ready.Done()
			<-start
			responses[i] = request("POST", leads, `{"values":{"name":"Concurrent","tags":"`+label+`"}}`)
		})
	}
	ready.Wait()
	close(start)
	done.Wait()
	after := catalog()
	shared, ok := after.FindLabel("общий")
	if !ok || len(after.Items) != len(before.Items)+1 || after.Version != before.Version+1 {
		t.Fatal("parallel creation must publish only one new tag", after)
	}
	for _, response := range responses {
		var row records.Row
		if response.Code != 201 || json.Unmarshal(response.Body.Bytes(), &row) != nil {
			t.Fatal(response.Code, response.Body)
		}
		check(row, shared.Label)
		saved, err := repo.Get(ctx, admin, "Lead", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		check(saved, shared.Key)
	}

	// Shared names on an entire graph resolve in one transaction. Related
	// projections are computed after the internal record graph is saved.
	parent := records.NewID()
	var child, graphResult records.Row
	call("POST", leads, `{"values":{"name":"Child","tags":"Общий","parentLeadId":"`+parent+`"},
		"related":[{"object":"Lead","id":"`+parent+`","values":{"name":"Parent","tags":["общий","Семья"]}}]}`, 201, &child)
	check(child, shared.Label)
	call("GET", leads+"/"+child.ID+"?relatedFields=parentLead.tags", "", 200, &graphResult)
	if got, _ := graphResult.RelatedValues["parentLead.tags"].([]any); !slices.Equal(got, []any{shared.Label, "Семья"}) {
		t.Fatalf("related tag labels: %#v", graphResult.RelatedValues)
	}
}
