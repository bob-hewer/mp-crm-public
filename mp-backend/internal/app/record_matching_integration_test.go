package app

import (
	"encoding/json"
	"reflect"
	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func batchItemDefinition(t *testing.T, id int64, member string) json.RawMessage {
	t.Helper()
	type body = map[string]any
	group := body{"fields": []string{"name", member}, "unique": true}
	if id != 0 {
		group["id"] = id
	}
	raw, err := json.Marshal(body{
		"settings": body{"indexes": body{
			"fields": []body{{"field": "name", "dedup": true}, {"field": "email", "dedup": true}, {"field": "phone", "unique": true}, {"field": "memo"}},
			"groups": []body{group},
		}},
		"fields": body{"phone": body{"type": "phone"}, "position": body{"type": "integer"}, "email": body{"type": "email"}, "memo": body{"type": "short_text"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func batchItemIndexes(id int64, member string) map[string]any {
	return map[string]any{
		"fields": []any{
			map[string]any{"field": "name", "unique": false, "dedup": true},
			map[string]any{"field": "email", "unique": false, "dedup": true},
			map[string]any{"field": "phone", "unique": true, "dedup": false},
			map[string]any{"field": "memo", "unique": false, "dedup": false},
		},
		"groups": []any{
			map[string]any{"id": float64(id), "fields": []any{"name", member}, "unique": true, "dedup": false},
		},
	}
}

func checkIndexManager(t *testing.T, web recordHTTPFixture, member string) (int64, string) {
	t.Helper()
	var manager metadata.ManagerView
	web.call("GET", "/api/web/admin/metadata", nil, 200, &manager)
	for _, object := range manager.Objects {
		if object.Key != "BatchItem" {
			continue
		}
		for _, field := range object.Fields {
			if slices.ContainsFunc(field.Properties, func(p metadata.ManagerProperty) bool { return p.Path == "/settings/unique" }) {
				t.Fatal("legacy unique property on field", field.Key)
			}
		}
		var groupID int64
		for _, prop := range object.Properties {
			if prop.Path == "/settings/uniqueSets" || prop.Path == "/settings/duplicateFields" {
				t.Fatal(prop.Path)
			}
			if prop.Path != "/settings/indexes" {
				continue
			}
			if prop.Declaration == nil || prop.Declaration.Shape == nil || prop.Declaration.Shape.Kind != "object" {
				t.Fatal(prop)
			}
			lists := prop.Declaration.Shape.Properties
			if lists["fields"].Items == nil || lists["groups"].Items == nil || lists["groups"].MaxItems != 8 || slices.Contains(lists["groups"].Items.Required, "id") {
				t.Fatal(lists)
			}
			single := lists["fields"].Items.Properties
			group := lists["groups"].Items.Properties
			id := group["id"]
			if id.Kind != "integer" || id.Minimum == nil || *id.Minimum != 1 || id.Maximum == nil || *id.Maximum != metadata.MaxIndexGroupID {
				t.Fatal(id)
			}
			if !slices.Contains(single["field"].Choices, "memo") || single["dedup"].Kind != "boolean" || single["unique"].Kind != "boolean" {
				t.Fatal(single)
			}
			if fields := group["fields"]; fields.Items == nil || !slices.Contains(fields.Items.Choices, "position") || fields.MinItems != 2 || fields.MaxItems != 8 {
				t.Fatal(group)
			}
			unique, dedup := group["unique"].Const, group["dedup"].Const
			if unique == nil || !*unique || dedup == nil || *dedup {
				t.Fatal(group)
			}
			var typed metadata.ObjectIndexes
			if err := json.Unmarshal(prop.Value, &typed); err != nil || len(typed.Groups) != 1 {
				t.Fatal(string(prop.Value), err)
			}
			groupID = typed.Groups[0].ID
			if groupID < 1 || groupID > metadata.MaxIndexGroupID {
				t.Fatal("invalid automatic index group ID", groupID)
			}
			var indexes map[string]any
			if err := json.Unmarshal(prop.Value, &indexes); err != nil || !reflect.DeepEqual(indexes, batchItemIndexes(groupID, member)) {
				t.Fatal(string(prop.Value), err)
			}
		}
		if groupID != 0 {
			return groupID, manager.Revision
		}
	}
	t.Fatal("index settings missing from object manager")
	return 0, ""
}

func checkMatchingCommands(t *testing.T, web, public recordHTTPFixture, groupID int64) {
	t.Helper()
	type body = map[string]any
	const object = "BatchItem"
	const phone = "+111222"
	const name = "Matched contact"
	input := body{"values": body{"name": name, "phone": phone, "position": 7, "email": "contact@example.test", "memo": "Lookup only"}}
	web.call("POST", web.recordsPath(object)+"/upsert", input, 404, nil)
	upsert := public.recordsPath(object) + "/upsert"
	public.call("POST", upsert, body{"values": body{"name": name}}, 400, nil)
	keyed := public
	keyed.idempotencyKey = records.NewID()
	var created, replay, updated records.Row
	keyed.call("POST", upsert, input, 200, &created)
	keyed.call("POST", upsert, input, 200, &replay)
	if !records.ValidID(created.ID) || created.Version != 1 || !reflect.DeepEqual(created, replay) {
		t.Fatal(created, replay)
	}
	change := body{"values": body{"phone": " " + phone + " ", "name": "Renamed"}}
	keyed.call("POST", upsert, change, 409, nil)
	for _, client := range []recordHTTPFixture{web, public} {
		var tag records.RecordSchema
		client.call("GET", client.recordsPath("Tag")+"/schema", nil, 200, &tag)
		if !reflect.DeepEqual(tag.Indexes, &metadata.ObjectIndexes{Fields: []metadata.FieldIndex{{Field: "code", Unique: true, Dedup: true}}, Groups: []metadata.IndexGroup{}}) {
			t.Fatal("expected both flags for the tag code and an empty groups array", tag.Indexes)
		}
		var link records.RecordSchema
		client.call("GET", client.recordsPath("BatchLink")+"/schema", nil, 200, &link)
		if link.Indexes == nil || link.Indexes.Fields == nil || len(link.Indexes.Fields) != 0 || len(link.Indexes.Groups) != 1 {
			t.Fatal("expected a group and an empty fields array", link.Indexes)
		}
		group := link.Indexes.Groups[0]
		if group.ID < 1 || group.ID > metadata.MaxIndexGroupID || !group.Unique || group.Dedup || !slices.Equal(group.Fields, []string{"item", "name"}) {
			t.Fatal(group)
		}
		path := client.recordsPath(object) + "/duplicates"
		var hits struct {
			Items []struct {
				ID      string
				Version int64
				Fields  []string
				Unique  bool
				GroupID *int64 `json:"groupId"`
			}
		}
		client.call("POST", path, body{"values": body{"memo": "Lookup only"}}, 200, &hits)
		if hits.Items == nil || len(hits.Items) != 0 {
			t.Fatal("lookup-only index contributed suggestions", hits)
		}
		client.call("POST", path, body{"values": body{"name": name}}, 200, &hits)
		if len(hits.Items) != 1 || hits.Items[0].ID != created.ID || hits.Items[0].Unique || !slices.Equal(hits.Items[0].Fields, []string{"name"}) {
			t.Fatal("expected an advisory match on the name alone", hits)
		}
		query := body{"values": body{"name": name, "position": 7, "phone": " " + phone + " ", "email": " contact@EXAMPLE.TEST ", "memo": "Lookup only"}}
		client.call("POST", path, query, 200, &hits)
		if len(hits.Items) != 4 {
			t.Fatal(hits)
		}
		seen := map[string]bool{}
		groupMatched := false
		for _, hit := range hits.Items {
			if hit.ID != created.ID || hit.Version != 1 || len(hit.Fields) == 0 {
				t.Fatal(hit)
			}
			if hit.Unique != (hit.Fields[0] == "phone" || len(hit.Fields) == 2) {
				t.Fatal(hit)
			}
			if len(hit.Fields) > 1 {
				if hit.GroupID == nil || *hit.GroupID != groupID || !slices.Equal(hit.Fields, []string{"name", "position"}) {
					t.Fatal(hit)
				}
				groupMatched = true
				continue
			}
			if hit.GroupID != nil {
				t.Fatal("unexpected group ID for a field", hit)
			}
			seen[hit.Fields[0]] = true
		}
		if !seen["name"] || !seen["phone"] || !seen["email"] || !groupMatched {
			t.Fatal(hits)
		}
		query["excludeId"] = created.ID
		client.call("POST", path, query, 200, &hits)
		if hits.Items == nil || len(hits.Items) != 0 {
			t.Fatal(hits)
		}
	}
	// No receipt is needed for an ordinary request. The normalized phone
	// selects the same record despite the change to its name.
	public.call("POST", upsert, change, 200, &updated)
	if updated.ID != created.ID || updated.Version != 2 || updated.Values["name"] != "Renamed" {
		t.Fatal(updated)
	}
	keyed.idempotencyKey = records.NewID()
	groupChange := body{"values": body{"name": "Renamed", "position": 7, "memo": "Edited"}}
	keyed.call("POST", upsert, groupChange, 200, &updated)
	keyed.call("POST", upsert, groupChange, 200, &replay)
	if updated.ID != created.ID || updated.Version != 3 || updated.Values["memo"] != "Edited" || !reflect.DeepEqual(updated, replay) {
		t.Fatal(updated, replay)
	}
	checkUpsertConflict(t, web, public, updated, phone)
	checkMergeCommand(t, web)
	checkMergeCommand(t, public)
}

func checkUpsertConflict(t *testing.T, web, public recordHTTPFixture, first records.Row, phone string) {
	t.Helper()
	type body = map[string]any
	const object = "BatchItem"
	path := public.recordsPath(object)
	var second records.Row
	public.call("POST", path, body{"values": body{"name": "Second", "position": 8}}, 201, &second)
	submission := body{"values": body{"phone": phone, "name": "Second", "position": 8}}
	keyed := public
	keyed.idempotencyKey = records.NewID()
	var receipt, replay map[string]string
	keyed.call("POST", path+"/upsert", submission, 202, &receipt)
	keyed.call("POST", path+"/upsert", submission, 202, &replay)
	id := receipt["conflictId"]
	if !records.ValidID(id) || len(receipt) != 1 || !reflect.DeepEqual(receipt, replay) {
		t.Fatal(receipt, replay)
	}
	for _, row := range []records.Row{first, second} {
		if got := public.get(object, row.ID); got.Version != row.Version || !reflect.DeepEqual(got.Values, row.Values) {
			t.Fatal("ambiguous request changed a record", got, row)
		}
	}
	suffix := "/" + id + "/resolve"
	cmd := body{"target": body{"id": first.ID, "version": first.Version}, "values": body{"name": "Reviewed"}}
	public.call("GET", path+"/conflicts", nil, 404, nil)
	public.call("POST", path+"/conflicts"+suffix, cmd, 404, nil)
	queue := web.recordsPath(object) + "/conflicts"
	for _, query := range []string{"?state=unknown", "?state=", "?state=open&state=resolved", "?offset=-1", "?limit=101", "?filter=x"} {
		web.call("GET", queue+query, nil, 400, nil)
	}
	var page struct {
		Items         []records.UpsertConflict
		Limit, Offset int
	}
	web.call("GET", queue, nil, 200, &page)
	if len(page.Items) != 1 || page.Limit != 50 || page.Offset != 0 {
		t.Fatal(page)
	}
	entry := page.Items[0]
	if entry.ID != id || entry.CreatedAt.IsZero() || entry.Values["phone"] != phone || entry.Values["name"] != "Second" || entry.ResolvedAt != nil || entry.TargetID != "" {
		t.Fatal(entry)
	}
	web.call("POST", queue+suffix, body{"target": cmd["target"]}, 400, nil)
	web.call("POST", queue+suffix, body{"target": cmd["target"], "values": nil}, 400, nil)
	web.call("POST", queue+suffix, body{"target": body{"id": first.ID, "version": first.Version + 1}, "values": cmd["values"]}, 409, nil)
	var reviewed records.Row
	web.call("POST", queue+suffix, cmd, 200, &reviewed)
	if reviewed.ID != first.ID || reviewed.Version != first.Version+1 || reviewed.Values["name"] != "Reviewed" || reviewed.Values["position"] != first.Values["position"] {
		t.Fatal(reviewed)
	}
	web.call("POST", queue+suffix, cmd, 409, nil)
	web.call("GET", queue+"?state=open", nil, 200, &page)
	if page.Items == nil || len(page.Items) != 0 {
		t.Fatal(page)
	}
	web.call("GET", queue+"?state=resolved&limit=1&offset=0", nil, 200, &page)
	if page.Limit != 1 || len(page.Items) != 1 || page.Items[0].ID != id || page.Items[0].TargetID != first.ID || page.Items[0].ResolvedAt == nil || page.Items[0].Values["name"] != "Second" {
		t.Fatal(page)
	}

	// Without a receipt key the same payload is a fresh submission. Select
	// an existing target explicitly without editing any of its attributes.
	var next map[string]string
	public.call("POST", path+"/upsert", submission, 202, &next)
	if next["conflictId"] == id || !records.ValidID(next["conflictId"]) {
		t.Fatal(next)
	}
	var retained records.Row
	cmd = body{"target": body{"id": reviewed.ID, "version": reviewed.Version}, "values": body{}}
	web.call("POST", queue+"/"+next["conflictId"]+"/resolve", cmd, 200, &retained)
	if !reflect.DeepEqual(reviewed, retained) {
		t.Fatal(reviewed, retained)
	}
	web.call("GET", queue+"?state=open", nil, 200, &page)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
}

func checkMergeCommand(t *testing.T, client recordHTTPFixture) {
	t.Helper()
	type body = map[string]any
	const object = "BatchItem"
	path := client.recordsPath(object)
	var target, source, link records.Row
	client.call("POST", path, body{"values": body{"name": "Target"}}, 201, &target)
	client.call("POST", path, body{"values": body{"name": "Source"}}, 201, &source)
	client.call("POST", client.recordsPath("BatchLink"), body{"values": body{"name": "Link", "itemId": source.ID}}, 201, &link)
	source = client.get(object, source.ID)
	target = client.get(object, target.ID)
	cmd := body{"target": body{"id": target.ID, "version": target.Version}, "source": body{"id": source.ID, "version": source.Version}, "confirm": false}
	var preview, result records.MergeResult
	client.call("POST", path+"/merge", cmd, 200, &preview)
	if preview.Applied || preview.Target.ID != target.ID || preview.Source.ID != source.ID || preview.Linked != 1 {
		t.Fatal(preview)
	}
	if got := client.get("BatchLink", link.ID); got.Values["itemId"] != source.ID || got.Version != link.Version {
		t.Fatal(got)
	}
	cmd["values"] = body{"name": "Consolidated"}
	cmd["confirm"] = true
	cmd["target"] = body{"id": target.ID, "version": target.Version + 1}
	client.call("POST", path+"/merge", cmd, 409, nil)
	cmd["target"] = body{"id": target.ID, "version": target.Version}
	client.call("POST", path+"/merge", cmd, 200, &result)
	if !result.Applied || result.Linked != 1 || result.Source.ID != source.ID || result.Target.ID != target.ID || result.Target.Values["name"] != "Consolidated" {
		t.Fatal(result)
	}
	if got := client.get("BatchLink", link.ID); got.Values["itemId"] != target.ID || got.Version <= link.Version {
		t.Fatal(got)
	}
	client.call("GET", path+"/"+source.ID, nil, 404, nil)
	if client.key == "" {
		var archived records.TrashedRow
		client.call("GET", path+"/trash/"+source.ID, nil, 200, &archived)
		cmd["target"] = body{"id": target.ID, "version": result.Target.Version}
		cmd["source"] = body{"id": source.ID, "version": archived.Version}
		delete(cmd, "values")
		client.call("POST", path+"/merge", cmd, 400, nil)
		cmd["values"] = body{"name": archived.Values["name"]}
		client.call("POST", path+"/merge", cmd, 200, &result)
		if !result.Applied || result.Linked != 0 || result.Target.Values["name"] != source.Values["name"] {
			t.Fatal(result)
		}
		client.call("GET", path+"/trash/"+source.ID, nil, 200, nil)
	}
}
