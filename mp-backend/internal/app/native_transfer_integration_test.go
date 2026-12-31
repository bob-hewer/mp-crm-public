package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestConfigurationTransferThroughBrowser(t *testing.T) {
	server := newRecordTestServer(t)
	t.Run("legacy import", func(t *testing.T) { testLegacyImport(t, server.web) })
	t.Run("native transfer", func(t *testing.T) { testNativeTransfer(t, server) })
	t.Run("catalog round trip", func(t *testing.T) { testCatalogRoundTrip(t, server) })
}

func testNativeTransfer(t *testing.T, server recordTestServer) {
	web := server.web
	web.T = t
	web.idempotencyKey = ""
	const route = "/api/web/admin/configuration/"
	const key = "TransferItem"
	const help = "Сумма оплаты\n{literal}"
	type objectMap = map[string]any
	id := records.NewID()
	pack := objectMap{
		"format": "mpcrm.configuration", "version": 1,
		"objects": objectMap{key: objectMap{
			"settings": objectMap{"allowManualCreate": false, "allowCreateRelation": false},
			"fields": objectMap{"amount": objectMap{
				"type": "decimal", "settings": objectMap{"description": help, "descriptionEnabled": true},
			}, "other": objectMap{
				"type": "relation", "settings": objectMap{"allowCreate": false, "description": help, "descriptionEnabled": false},
			}},
			"relations": objectMap{"other": objectMap{"targets": []string{key}}},
		}},
		"records": []objectMap{{"object": key, "id": id, "values": objectMap{"name": "First", "amount": "745.12"}}},
	}
	body := objectMap{"package": pack}
	var preview transfer.NativeReview
	web.call("POST", route+"preview", body, 200, &preview)
	if len(preview.Digest) != 64 || preview.Records != 1 || len(preview.Objects) != 1 || preview.Objects[0] != key {
		t.Fatal(preview)
	}
	body["digest"] = preview.Digest
	web.call("POST", route+"apply", body, 200, nil)
	web.call("POST", route+"apply", body, 409, nil)
	web.call("POST", route+"export", objectMap{"records": map[string][]string{key: {records.NewID()}}}, 400, nil)
	var exported transfer.Package
	web.call("POST", route+"export", objectMap{"objects": []string{key}, "records": map[string][]string{key: {id}}}, 200, &exported)
	if len(exported.Objects) != 1 || len(exported.Records) != 1 || exported.Records[0].ID != id || exported.Records[0].Values["amount"] != "745.12" || len(exported.Records[0].Values) != 3 || exported.Records[0].Values["otherId"] != nil {
		t.Fatal("unexpected portable values", exported)
	}
	var definition struct {
		Settings map[string]any
		Fields   map[string]struct{ Settings map[string]any }
	}
	if err := json.Unmarshal(exported.Objects[key], &definition); err != nil {
		t.Fatal(err)
	}
	for field, enabled := range map[string]bool{"amount": true, "other": false} {
		settings := definition.Fields[field].Settings
		if settings["descriptionEnabled"] != enabled || settings["description"] != help {
			t.Fatalf("field description changed during transfer for %s: %v", field, settings)
		}
	}
	if definition.Settings["allowCreateManual"] != false || definition.Settings["allowCreateRelation"] != false ||
		definition.Fields["other"].Settings["allowCreateRelation"] != false || definition.Settings["allowManualCreate"] != nil || definition.Fields["other"].Settings["allowCreate"] != nil {
		t.Fatal("creation settings lost during transfer", definition)
	}
	var duplicate transfer.NativeReview
	web.call("POST", route+"preview", objectMap{"package": exported}, 200, &duplicate)
	if duplicate.Digest != "" || len(duplicate.Matches[id]) == 0 || !duplicate.Matches[id][0].Unique {
		t.Fatal("repeat import missed UUID", duplicate)
	}

	// Loading an authored definition in the object editor is a read.
	web.call("POST", route+"export", objectMap{"objects": []string{key}, "sourceOnly": true}, 200, nil)
	web.call("POST", route+"export", objectMap{"objects": []string{key}, "sourceOnly": true, "records": map[string][]string{key: {id}}}, 400, nil)

	// A fresh session must find a receipt for each command, including a
	// rejected replay. Neither preview made a transfer.
	web = server.login(t)
	var rows []json.RawMessage
	web.call("GET", route+"history?limit=3", nil, 200, &rows)
	if len(rows) != 3 {
		t.Fatal("unexpected receipts", rows)
	}
	checkTransferReceipt(t, rows[0], "export", "", 1, 1)
	checkTransferReceipt(t, rows[1], "export", "missing_import_dependency", 0, 0)
	checkTransferReceipt(t, rows[2], "import", "import_conflict", 0, 0)
	web.call("GET", route+"history?offset=3&limit=1", nil, 200, &rows)
	if len(rows) != 1 {
		t.Fatalf("expected one older transfer, got %d", len(rows))
	}
	checkTransferReceipt(t, rows[0], "import", "", 1, 1)
	web.call("GET", route+"history?subjectId="+id, nil, 400, nil)
}

func checkTransferReceipt(t *testing.T, raw json.RawMessage, kind, failure string, objects, count int) {
	t.Helper()
	var receipt struct {
		ID, Kind, State, Error               string
		StartedAt, FinishedAt                time.Time
		Objects, Records, Catalogs, Warnings int
	}
	// Allow only the aggregate fields. A package or a raw validation
	// detail can contain data that is no longer readable by this user.
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&receipt); err != nil {
		t.Fatal(err)
	}
	state := "succeeded"
	if failure != "" {
		state = "failed"
	}
	if !records.ValidID(receipt.ID) || receipt.Kind != kind || receipt.State != state || receipt.Error != failure ||
		receipt.StartedAt.IsZero() || receipt.FinishedAt.Before(receipt.StartedAt) || receipt.Records != count || receipt.Objects != objects {
		t.Fatalf("unexpected transfer receipt %+v", receipt)
	}
}

func testCatalogRoundTrip(t *testing.T, server recordTestServer) {
	web := server.login(t)
	const route = "/api/web/admin/configuration/"
	id := records.NewID()
	keys := []string{"TransferBatch", "TransferOrder", "TransferPosition"}
	list := json.RawMessage(`{"name":"Rank","key":"orderRank","names":{"ru":"Ранг","en":"Rank"},"options":["normal","later"]}`)
	pack := transfer.Package{
		Format: "mpcrm.configuration", Version: 1,
		Objects: map[string]json.RawMessage{
			keys[0]: json.RawMessage(`{"fields":{"orders":{"type":"relation_many"}},"relations":{"orders":{"targets":["TransferOrder"]}}}`),
			keys[1]: json.RawMessage(`{"fields":{"position":{"type":"relation"}},"relations":{"position":{"targets":["TransferPosition"]}}}`),
			keys[2]: json.RawMessage(`{"fields":{"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`),
		},
		Catalogs: map[string]json.RawMessage{id: list},
		Records:  []records.Node{},
	}
	type request = map[string]any
	var missing transfer.NativeReview
	web.call("POST", route+"preview", request{"package": pack, "objects": keys[:1]}, 200, &missing)
	if missing.Digest != "" || len(missing.Conflicts) != 1 || missing.Conflicts[0] != (transfer.Conflict{Object: keys[0], Path: "/relations/orders", Code: "missing_object"}) {
		t.Fatal("missing link", missing)
	}
	var malformed struct{ Issues []records.FieldError }
	invalid := request{"format": pack.Format, "version": pack.Version, "records": pack.Records, "objects": request{
		"TransferWrong": json.RawMessage(`{"fields":{"qty":{"type":"integer","settings":{"unsupported":"secret"}}}}`),
	}}
	web.call("POST", route+"preview", request{"package": invalid}, 400, &malformed)
	if len(malformed.Issues) == 0 || malformed.Issues[0].Object != "TransferWrong" || malformed.Issues[0].Path == "" {
		t.Fatal("missing setting diagnostic", malformed)
	}
	var initial transfer.NativeReview
	web.call("POST", route+"preview", request{"package": pack}, 200, &initial)
	if len(initial.Digest) != 64 || !reflect.DeepEqual(initial.Objects, keys) || !reflect.DeepEqual(initial.Catalogs, []string{id}) {
		t.Fatal("initial review", initial)
	}
	web.call("POST", route+"apply", request{"package": pack, "digest": initial.Digest}, 200, nil)
	export := func() transfer.Package {
		t.Helper()
		var result transfer.Package
		web.call("POST", route+"export", request{"objects": keys}, 200, &result)
		return result
	}
	exported := export()
	var catalog, expected map[string]any
	if len(exported.Objects) != 3 || len(exported.Catalogs) != 1 || json.Unmarshal(exported.Catalogs[id], &catalog) != nil ||
		json.Unmarshal(list, &expected) != nil || !reflect.DeepEqual(catalog, expected) {
		t.Fatal("lost catalog data", catalog)
	}
	for _, keep := range [][]string{{}, keys} {
		var review transfer.NativeReview
		web.call("POST", route+"preview", request{"package": exported, "objects": keys, "keepExisting": keep}, 200, &review)
		if len(review.Conflicts)+len(review.Objects)+len(review.Catalogs)+review.Records != 0 || len(review.Dependencies) != 2 || review.Revision == initial.Revision {
			t.Fatal("expected unchanged preview", review)
		}
	}
	if !reflect.DeepEqual(export(), exported) {
		t.Fatal("preview changed exported configuration")
	}
	// An external producer can include an empty translation map. After the
	// first publication the installed definition omits that map.
	bareID := records.NewID()
	field := json.RawMessage(`{"fields":{"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + bareID + `"}}}}}`)
	external := transfer.Package{Format: pack.Format, Version: pack.Version, Objects: map[string]json.RawMessage{"PlainRank": field},
		Catalogs: map[string]json.RawMessage{bareID: json.RawMessage(`{"name":"Plain","names":{},"options":["a","b"]}`)}, Records: []records.Node{}}
	for i := 0; i < 3; i++ {
		if i == 2 {
			external.Objects["AnotherRank"] = field
		}
		var review, applied transfer.NativeReview
		web.call("POST", route+"preview", request{"package": external}, 200, &review)
		if len(review.Conflicts) != 0 || review.Digest == "" || i == 1 && len(review.Objects) != 0 || i > 0 && len(review.Catalogs) != 0 || i == 2 && !reflect.DeepEqual(review.Objects, []string{"AnotherRank"}) {
			t.Fatal(i, review)
		}
		web.call("POST", route+"apply", request{"package": external, "digest": review.Digest}, 200, &applied)
		if i == 1 && applied.Revision != review.Revision {
			t.Fatal("no-op changed revision", review, applied)
		}
	}
	if !reflect.DeepEqual(export().Catalogs, exported.Catalogs) {
		t.Fatal("unrelated catalog translations changed")
	}

}

func TestCreationLockThroughNativeTransfer(t *testing.T) {
	server := newRecordTestServer(t)
	web := server.web
	type obj = map[string]any
	const key = "Contract"
	const transferPath = "/api/web/admin/configuration/"
	pack := obj{"format": "mpcrm.configuration", "version": 1, "objects": obj{key: obj{"fields": obj{
		"reference": obj{"type": "short_text", "settings": obj{"editability": "read_only_after_create"}},
	}}}, "records": []obj{}}
	var review transfer.NativeReview
	web.call("POST", transferPath+"preview", obj{"package": pack}, 200, &review)
	web.call("POST", transferPath+"apply", obj{"package": pack, "digest": review.Digest}, 200, nil)
	public, account := web.issueRecordKey()
	general := web.get("Role", metadata.GeneralRoleID)
	web.call("PUT", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), general.ID, account.UserID, general.Version), nil, 200, nil)
	for _, client := range []recordHTTPFixture{web, public} {
		path := client.recordsPath(key)
		for _, values := range []obj{{"name": "Empty"}, {"name": "With value", "reference": "Initial"}} {
			var created records.Row
			client.call("POST", path, obj{"values": values}, 201, &created)
			client.call("PATCH", path+"/"+created.ID, obj{"version": created.Version, "values": obj{"reference": "Changed"}}, 403, nil)
			if saved := client.get(key, created.ID); saved.Values["reference"] != values["reference"] {
				t.Fatalf("creation-only value changed: %+v", saved)
			}
		}
	}
}

func TestTransferScopedDecisions(t *testing.T) {
	web := newRecordTestServer(t).web
	type obj = map[string]any
	const route = "/api/web/admin/configuration/"
	const key = "TransferProposal"
	source := func(title, amount, stage string) obj {
		return obj{"format": "mpcrm.configuration", "version": 1, "records": []obj{}, "objects": obj{key: obj{
			"settings": obj{"titleField": title},
			"fields":   obj{"amount": obj{"type": "short_text", "settings": obj{"defaultValue": amount}}, "stage": obj{"type": "short_text", "settings": obj{"defaultValue": stage}}},
		}}}
	}
	apply := func(pack obj, choices obj) transfer.NativeReview {
		t.Helper()
		var preview transfer.NativeReview
		in := obj{"package": pack, "choices": choices}
		web.call("POST", route+"preview", in, 200, &preview)
		if preview.Digest == "" {
			t.Fatal(preview)
		}
		in["digest"] = preview.Digest
		web.call("POST", route+"apply", in, 200, nil)
		return preview
	}
	apply(source("name", "local", "local"), obj{})
	base := "/objects/" + key
	result := apply(source("stage", "incoming", "incoming"), obj{base: "keep", base + "/fields/amount": "replace"})
	if len(result.Objects) != 1 {
		t.Fatal(result)
	}
	var pack obj
	web.call("POST", route+"export", obj{"objects": []string{key}}, 200, &pack)
	doc := pack["objects"].(obj)[key].(obj)
	fields := doc["fields"].(obj)
	if doc["settings"].(obj)["titleField"] != "name" || fields["amount"].(obj)["settings"].(obj)["defaultValue"] != "incoming" || fields["stage"].(obj)["settings"].(obj)["defaultValue"] != "local" {
		t.Fatal(doc)
	}
}

func TestTransferPartialRoles(t *testing.T) {
	type obj = map[string]any
	const route = "/api/web/admin/configuration/"
	const rolePath = "/api/web/admin/acl/roles/"
	const order = "TransferOrder"
	target := newRecordTestServer(t)
	src, dst := newRecordTestServer(t).web, target.web
	apply := func(web recordHTTPFixture, in obj) transfer.NativeReview {
		t.Helper()
		var review transfer.NativeReview
		web.call("POST", route+"preview", in, 200, &review)
		if review.Digest == "" {
			t.Fatal(review)
		}
		in["digest"] = review.Digest
		web.call("POST", route+"apply", in, 200, nil)
		delete(in, "digest")
		return review
	}
	role := func(web recordHTTPFixture, key, name string) string {
		t.Helper()
		var row records.Row
		web.call("POST", web.recordsPath("Role"), obj{"values": obj{"name": name, "key": key}}, 201, &row)
		return row.ID
	}
	inspect := func(web recordHTTPFixture, key string) metadata.RoleInspection {
		t.Helper()
		var out metadata.RoleInspection
		web.call("GET", rolePath+key, nil, 200, &out)
		return out
	}
	apply(src, obj{"package": obj{"format": "mpcrm.configuration", "version": 1, "objects": obj{order: obj{"fields": obj{"price": obj{"type": "decimal"}}}}, "records": []obj{}}})
	from := role(src, "seller", "Same")
	src.grantRole("seller", func(d *metadata.RoleTemplate) { d.Admin["crm"]["read"] = true }, map[string][]string{order: {"read", "update"}, "Task": {"read"}})
	local := role(dst, "manager", "Local")
	dst.grantRole("manager", nil, map[string][]string{"Task": {"read"}})
	same := role(dst, "other", "Same")
	var pack obj
	src.call("POST", route+"export", obj{"mode": "selective", "objects": []string{order}, "roles": []string{from}, "includeResources": true}, 200, &pack)
	permission := "/objects/" + order + "/read"
	selection := obj{"package": pack, "choices": obj{}, "roles": obj{from: obj{"action": "merge", "target": local, "permissions": []string{permission, "/admin/crm/read"}}}}
	apply(dst, selection)
	got := inspect(dst, "manager")
	grants := got.Policies[order].Grants
	if len(grants) != 1 || grants[0].Action != "read" || grants[0].RoleID != local || !got.Definition.Admin["crm"]["read"] || len(got.Policies["Task"].Grants) != 1 {
		t.Fatal(got)
	}
	if other := inspect(dst, "other"); other.RoleID != same || len(other.Policies[order].Grants) > 0 {
		t.Fatal(other)
	}
	if review := apply(dst, selection); len(review.Settings)+len(review.Differences) != 0 {
		t.Fatal("repeat", review)
	}
	selection["roles"] = obj{from: obj{"action": "create", "name": "Imported", "permissions": []string{permission}, "fields": obj{permission: []string{"name"}}}}
	apply(dst, selection)
	created := inspect(dst, "seller")
	g := created.Policies[order].Grants
	if len(g) != 1 || g[0].Action != "read" || created.Definition.Admin["crm"]["read"] || len(created.Policies["Task"].Grants) != 0 || !reflect.DeepEqual(g[0].Fields, []string{"name"}) {
		t.Fatal(created)
	}
	var bound []string
	if err := target.pool.QueryRow(target.ctx, `SELECT array_agg(f.key ORDER BY r.position) FROM mpcrm_metadata.properties p
	JOIN mpcrm_metadata.property_references r USING(factory,section,entity_id,path)
	JOIN mpcrm_metadata.entities f ON f.id=r.field_id
	WHERE p.role_id=$1 AND p.section='acl/objects' AND p.action='read' AND p.path[cardinality(p.path)]='fields'`, created.RoleID).Scan(&bound); err != nil || !reflect.DeepEqual(bound, []string{"name"}) {
		t.Fatal("missing grant bindings", bound, err)
	}
	public, account := dst.issueRecordKey()
	roleRow := dst.get("Role", local)
	dst.call("PUT", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", dst.recordsPath("Role"), local, account.UserID, roleRow.Version), nil, 200, nil)
	var orderRow records.Row
	dst.call("POST", dst.recordsPath(order), obj{"values": obj{"name": "Test offer", "price": "12.3"}}, 201, &orderRow)
	if row := public.get(order, orderRow.ID); row.Values["price"] != "12.3" {
		t.Fatal("mapped read access", row)
	}
	public.call("PATCH", public.recordsPath(order)+"/"+orderRow.ID, obj{"version": orderRow.Version, "values": obj{"price": "19.5"}}, 403, nil)
	selection["roles"] = obj{from: obj{"action": "skip"}}
	apply(dst, selection)
	if after := inspect(dst, "seller"); !reflect.DeepEqual(after.Policies, created.Policies) {
		t.Fatal("skip changed role")
	}
}

func TestTransferObjectSettings(t *testing.T) {
	type obj = map[string]any
	const route = "/api/web/admin/configuration/"
	const order = "TransferOffer"
	const flow = "/api/web/admin/workflows/completeOffer"
	src, dst := newRecordTestServer(t).web, newRecordTestServer(t).web
	apply := func(web recordHTTPFixture, in obj) transfer.NativeReview {
		t.Helper()
		var review transfer.NativeReview
		web.call("POST", route+"preview", in, 200, &review)
		if review.Digest == "" {
			t.Fatal(review)
		}
		in["digest"] = review.Digest
		web.call("POST", route+"apply", in, 200, nil)
		delete(in, "digest")
		return review
	}
	apply(src, obj{"package": obj{"format": "mpcrm.configuration", "version": 1, "objects": obj{
		order:          obj{"fields": obj{"partner": obj{"type": "relation"}}, "relations": obj{"partner": obj{"targets": []string{"OfferPartner"}}}},
		"OfferPartner": obj{"fields": obj{"code": obj{"type": "short_text"}}},
	}, "records": []obj{}}})
	path := src.recordsPath(order)
	var schema struct{ Revision string }
	src.call("GET", path+"/schema", nil, 200, &schema)
	src.call("PUT", path+"/layouts/compact", obj{"revision": schema.Revision, "version": 0, "fields": []string{"name"}, "content": obj{"field": "name"}}, 200, nil)
	src.call("POST", path+"/views", obj{"name": "Recent offers", "scope": "shared", "columns": []obj{{"field": "name", "width": 240}}}, 201, nil)
	src.call("PUT", flow, obj{"revision": 0, "definition": obj{"object": order, "label": "Complete", "scope": "object", "placements": []string{"button"}, "start": "done", "nodes": obj{"done": obj{"kind": "end"}}}}, 200, nil)
	src.call("POST", flow+"/publish", obj{"revision": 1, "active": true}, 200, nil)
	var pack obj
	src.call("POST", route+"export", obj{"mode": "selective", "objects": []string{order}}, 200, &pack)
	if len(pack["objects"].(obj)) != 2 {
		t.Fatal("missing relation dependency")
	}
	in := obj{"package": pack, "choices": obj{}}
	layout := pack["settings"].(obj)[order].(obj)["layouts"].(obj)["compact"].(obj)
	layout["fields"] = []string{"missing"}
	dst.call("POST", route+"preview", in, 400, nil)
	layout["fields"] = []string{"name"}
	apply(dst, in)
	var page records.EditorPage
	dst.call("GET", path+"/layouts/compact", nil, 200, &page)
	if page.Layout == nil || len(page.Layout.Fields) != 1 || page.Layout.Fields[0] != "name" {
		t.Fatal("layout missing")
	}
	var views records.ViewList
	dst.call("GET", path+"/views", nil, 200, &views)
	if len(views.Items) != 1 || views.Items[0].Name != "Recent offers" {
		t.Fatal(views)
	}
	var draft struct{ Revision, Published int64 }
	dst.call("GET", flow, nil, 200, &draft)
	if draft.Published == 0 {
		t.Fatal("not published")
	}
	if r := apply(dst, in); len(r.Differences)+len(r.Settings)+len(r.Objects) != 0 {
		t.Fatal("repeat", r)
	}
	var changed records.Layout
	dst.call("PUT", path+"/layouts/compact", obj{"revision": page.Schema.Revision, "version": page.Layout.Version, "fields": []string{"partner"}, "content": obj{"field": "partner"}}, 200, &changed)
	if r := apply(dst, in); len(r.Settings) != 1 || len(r.Differences) != 1 || len(r.Objects) != 0 {
		t.Fatal("layout-only transfer", r)
	}
	page = records.EditorPage{}
	dst.call("GET", path+"/layouts/compact", nil, 200, &page)
	if page.Layout == nil || page.Layout.Fields[0] != "name" {
		t.Fatal("layout not replaced")
	}
	edit := func(label string) {
		dst.call("PUT", flow, obj{"revision": draft.Revision, "definition": obj{"object": order, "label": label, "scope": "object", "placements": []string{"button"}, "start": "done", "nodes": obj{"done": obj{"kind": "end"}}}}, 200, &draft)
	}
	edit("Updated")
	var reviewed transfer.NativeReview
	dst.call("POST", route+"preview", in, 200, &reviewed)
	edit("Changed again")
	in["digest"] = reviewed.Digest
	dst.call("POST", route+"apply", in, 409, nil)
}

func TestTransferRecordDecisions(t *testing.T) {
	web := newRecordTestServer(t).web
	type obj = map[string]any
	const route = "/api/web/admin/configuration/"
	const key = "TransferProduct"
	id := records.NewID()
	row := obj{"object": key, "id": id, "values": obj{"name": "Initial", "price": "12.3"}}
	pack := obj{"format": "mpcrm.configuration", "version": 1, "objects": obj{key: obj{"fields": obj{"price": obj{"type": "decimal"}}}}, "records": []obj{row}}
	choices := obj{}
	in := obj{"package": pack, "choices": choices}
	preview := func() transfer.NativeReview {
		t.Helper()
		var result transfer.NativeReview
		web.call("POST", route+"preview", in, 200, &result)
		if result.Digest == "" {
			t.Fatal(result)
		}
		return result
	}
	apply := func(review transfer.NativeReview, status int) {
		t.Helper()
		in["digest"] = review.Digest
		web.call("POST", route+"apply", in, status, nil)
		delete(in, "digest")
	}
	apply(preview(), 200)
	row["values"] = obj{"name": "Offer", "price": "16.2"}
	path := "/objects/" + key + "/records/" + id
	choices[path] = "keep"
	choices[path+"/fields/price"] = "replace"
	report := preview()
	if len(report.Differences) != 1 || report.Losses == nil || len(report.Losses.Records[key]) != 1 {
		t.Fatal(report)
	}
	v := web.get(key, id).Version
	web.call("PATCH", web.recordsPath(key)+"/"+id, obj{"version": v, "values": obj{"name": "Local"}}, 200, nil)
	apply(report, 409)
	apply(preview(), 200)
	updated := web.get(key, id)
	if updated.Values["name"] != "Local" || updated.Values["price"] != "16.2" {
		t.Fatal(updated)
	}
	delete(choices, path)
	apply(preview(), 200)
	if got := web.get(key, id); got.Values["name"] != "Offer" {
		t.Fatal(got)
	}
	if got := preview(); got.Records != 0 || len(got.Differences) > 0 || len(got.Matches) > 0 {
		t.Fatal("identical record", got)
	}
}

func TestTransferCatalogIdentity(t *testing.T) {
	web := newRecordTestServer(t).web
	type obj = map[string]any
	const route = "/api/web/admin/configuration/"
	const key = "TransferChoice"
	local, foreign := records.NewID(), records.NewID()
	pack := func(id string, options []string) obj {
		return obj{"format": "mpcrm.configuration", "version": 1, "objects": obj{key: obj{"fields": obj{"tier": obj{"type": "enum", "settings": obj{"optionSource": obj{"kind": "catalog", "catalogId": id}}}}}}, "records": []obj{}, "catalogs": obj{id: obj{"key": "serviceLevel", "name": "Level", "names": obj{}, "options": options}}}
	}
	apply := func(bundle obj, choices obj) transfer.NativeReview {
		t.Helper()
		var review transfer.NativeReview
		in := obj{"package": bundle, "choices": choices}
		web.call("POST", route+"preview", in, 200, &review)
		if review.Digest == "" {
			t.Fatal(review)
		}
		in["digest"] = review.Digest
		web.call("POST", route+"apply", in, 200, nil)
		return review
	}
	apply(pack(local, []string{"a", "b"}), obj{})
	if r := apply(pack(foreign, []string{"a", "b"}), obj{}); len(r.Differences)+len(r.Objects)+len(r.Catalogs) != 0 {
		t.Fatal("equal lists", r)
	}
	incoming := pack(foreign, []string{"b", "a"})
	if r := apply(incoming, obj{"/catalogs/" + local: "keep"}); len(r.Differences) != 1 || len(r.Catalogs) != 0 {
		t.Fatal("local list", r)
	}
	if r := apply(incoming, obj{}); len(r.Differences) != 1 || len(r.Catalogs) != 1 || r.Catalogs[0] != local {
		t.Fatal("incoming list", r)
	}
	var result transfer.Package
	web.call("POST", route+"export", obj{"objects": []string{key}}, 200, &result)
	var list struct{ Options []string }
	if json.Unmarshal(result.Catalogs[local], &list) != nil || !reflect.DeepEqual(list.Options, []string{"b", "a"}) {
		t.Fatal("order not restored")
	}
}

func TestTransferRoleReferences(t *testing.T) {
	src, dst := newRecordTestServer(t).web, newRecordTestServer(t).web
	type obj = map[string]any
	const route = "/api/web/admin/configuration/"
	const key = "TransferQuote"
	var role records.Row
	src.call("POST", src.recordsPath("Role"), obj{"values": obj{"name": "Sales", "key": "sales"}}, 201, &role)
	id := records.NewID()
	pack := obj{"format": "mpcrm.configuration", "version": 1,
		"objects": obj{key: obj{"fields": obj{"manager": obj{"type": "relation"}}, "relations": obj{"manager": obj{"targets": []string{"Role"}}}}},
		"records": []obj{{"object": key, "id": id, "values": obj{"name": "Plan", "managerId": role.ID}}},
		"roles":   obj{role.ID: obj{"name": "Sales", "key": "sales", "permissions": obj{}}}}
	selection := obj{"package": pack, "choices": obj{}, "roles": obj{role.ID: obj{"action": "skip"}}}
	var skipped transfer.NativeReview
	dst.call("POST", route+"preview", selection, 200, &skipped)
	if len(skipped.Conflicts) != 1 || skipped.Conflicts[0].Path != "/records/"+id+"/fields/manager" || skipped.Digest != "" {
		t.Fatal("missing role diagnostic", skipped)
	}
	selection["roles"] = obj{role.ID: obj{"action": "create"}}
	var review transfer.NativeReview
	dst.call("POST", route+"preview", selection, 200, &review)
	if review.Digest == "" {
		t.Fatal(review)
	}
	selection["digest"] = review.Digest
	dst.call("POST", route+"apply", selection, 200, nil)
	var created metadata.RoleInspection
	dst.call("GET", "/api/web/admin/acl/roles/sales", nil, 200, &created)
	if got := dst.get(key, id); got.Values["managerId"] != created.RoleID || created.RoleID == role.ID {
		t.Fatal(got)
	}
}

func TestTransferFactoryCatalogOverride(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	id := metadata.FieldCatalogID("Task", "priority")
	source.web.call("PUT", "/api/web/admin/metadata/catalogs", obj{"revision": source.store.Snapshot().Digest(), "id": id, "key": "taskPriority", "name": "Task · priority", "options": []string{"normal", "later"}}, 200, nil)
	var pack transfer.Package
	source.web.call("POST", systemRoute+"export", obj{"mode": "selective", "objects": []string{"Task"}}, 200, &pack)
	if pack.Catalogs[id] == nil {
		t.Fatal("missing factory catalog override")
	}
	body := obj{"choices": obj{}, "package": pack}
	var review transfer.NativeReview
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Catalogs) != 1 {
		t.Fatal("catalog not offered", review)
	}
	body["digest"] = review.Digest
	target.web.call("POST", systemRoute+"apply", body, 200, nil)
	if !target.store.Snapshot().Definitions().OptionCatalogs[id].HasActiveOption("later") {
		t.Fatal("priority not restored")
	}
}

func TestTransferOnlyEmptyMessages(t *testing.T) {
	srv := newRecordTestServer(t)
	var failure struct{ Issues []records.FieldError }
	srv.web.call("POST", systemRoute+"export", map[string]any{"mode": "selective", "includeMessages": true}, 400, &failure)
	if len(failure.Issues) != 1 || failure.Issues[0].Code != "empty_messages" {
		t.Fatal("missing explanation", failure)
	}
}
