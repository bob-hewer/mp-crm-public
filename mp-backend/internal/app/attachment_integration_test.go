package app

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net/http"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

func checkBoundUploads(t *testing.T, web recordHTTPFixture, rawID, roleID string, legacyGet func(string, string, []byte, int) []byte, forms bool, pool *pgxpool.Pool) {
	type obj = map[string]any
	const base = "/api/web/attachments"
	const manager = "/api/web/admin/metadata"
	var catalog struct{ Revision string }
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, obj{"revision": catalog.Revision, "objects": obj{
		"Asset":  obj{"fields": obj{"body": obj{"type": "rich_text"}, "picture": obj{"type": "image", "settings": obj{"mode": "avatar"}}, "files": obj{"type": "attachments"}}},
		"Poster": obj{"fields": obj{"banner": obj{"type": "image", "settings": obj{"mode": "cover"}}}},
		"Task": obj{"fields": obj{"banner": obj{"type": "image", "settings": obj{"mode": "cover",
			"rules": obj{"visible": []obj{{"field": "name", "op": "eq", "value": "Hidden"}}}}}}},
		"Order": obj{"fields": obj{"asset": obj{"type": "relation"}, "assets": obj{"type": "relation_many"}, "poster": obj{"type": "relation"}}, "relations": obj{"asset": obj{"targets": []string{"Asset"}}, "assets": obj{"targets": []string{"Asset"}}, "poster": obj{"targets": []string{"Poster"}}}},
	}}, 200, nil)
	web.grantRole("imageReader", nil, map[string][]string{"Asset": {"read"}, "Poster": {"read"}, "Order": {"read"}})
	transfer := func(method, path string, data []byte, want int) []byte {
		t.Helper()
		r, err := http.NewRequestWithContext(t.Context(), method, web.addr+path, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Origin", graphOrigin)
		r.Header.Set("X-CSRF-Token", web.csrf)
		r.Header.Set("Content-Type", "application/octet-stream")
		resp, err := web.client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != want {
			t.Fatalf("%s %s => %d expected %d err %v (%q)", method, path, resp.StatusCode, want, err, b)
		}
		return b
	}
	upload := func(field string, data []byte) storage.Attachment {
		t.Helper()
		b := transfer("POST", base+"?object=Asset&name=sample&field="+field, data, 201)
		var v storage.Attachment
		if err := json.Unmarshal(b, &v); err != nil || !records.ValidID(v.ID) || v.Size != int64(len(data)) || v.ExpiresAt == nil {
			t.Fatal(string(b), err)
		}
		return v
	}
	plain := []byte("linked bytes")
	file := upload("files", plain)
	legacyGet("GET", "/api/v1/storage/files/"+file.ID, nil, 404)
	legacyGet("GET", "/api/v1/attachments/"+file.ID, nil, 404)
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 60, 35))); err != nil {
		t.Fatal(err)
	}
	transfer("POST", base+"?object=Asset&name=bad&field=picture", plain, 400)
	for _, ext := range []string{"jpg", "PNG", "webp", "gif"} {
		transfer("POST", base+"?object=Asset&name=bad."+ext+"&field=picture", plain, 400)
	}
	transfer("POST", base+"?object=Asset&name=bad.png&field=picture", buf.Bytes()[:40], 400)
	transfer("POST", base+"?object=Asset&name=bad.jpeg&field=picture", buf.Bytes(), 400)
	var stagedImages int
	if err := pool.QueryRow(t.Context(), "SELECT count(*) FROM mpcrm_records.uploads WHERE field_key='picture'").Scan(&stagedImages); err != nil || stagedImages != 0 {
		t.Errorf("invalid images reached storage: %d, %v", stagedImages, err)
	}
	// The same bytes and name remain valid in an ordinary attachment field.
	transfer("POST", base+"?object=Asset&name=bad.jpg&field=files", plain, 201)
	photo := upload("picture", buf.Bytes())
	if photo.Value == nil || photo.Value.Image.Width != 60 {
		t.Fatal(photo)
	}
	path := web.recordsPath("Asset")
	// P0: repeated references share one claim. A document cannot adopt a
	// receipt from another field, actor, or record.
	rich := func(id string) obj {
		media := obj{"type": "media", "attrs": obj{"kind": "image", "fileId": id}}
		return obj{"schemaVersion": 1, "doc": obj{"type": "doc", "content": []obj{media, media}}}
	}
	rejectDocument := func(id string) {
		web.call("POST", path, obj{"values": obj{"name": "Document", "body": rich(id)}}, 400, nil)
	}
	rejectDocument(file.ID)
	inline := upload("body", buf.Bytes())
	legacyGet("GET", "/api/v1/attachments/"+inline.ID, nil, 404)
	web.call("POST", path, obj{"values": obj{"name": "bad", "files": []string{file.ID, rawID}}}, 400, nil)
	tampered := *photo.Value
	tampered.Image.Crop.Width = 1
	web.call("POST", path, obj{"values": obj{"name": "bad", "picture": tampered}}, 400, nil)
	var row records.Row
	web.call("POST", path, obj{"values": obj{"name": "One", "body": rich(inline.ID), "files": []string{file.ID}, "picture": photo.Value}}, 201, &row)
	if !bytes.Equal(legacyGet("GET", "/api/v1/attachments/"+inline.ID, nil, 200), buf.Bytes()) {
		t.Fatal("record media changed")
	}
	tree := path + "/" + row.ID + "/attachment-tree"
	var counted, body records.AttachmentTreePage
	web.call("POST", tree, obj{"includeTotal": true}, 200, &counted)
	if counted.Total == nil || *counted.Total != 3 {
		t.Fatal("count the photo, ordinary file and repeated inline media once each", counted)
	}
	web.call("POST", tree, obj{"field": "body"}, 200, &body)
	if len(body.Items) != 1 || body.Items[0].ID != inline.ID {
		t.Fatal("rich text originals", body)
	}
	rejectDocument(inline.ID)
	web.call("POST", path, obj{"values": obj{"name": "Two", "files": []string{file.ID}}}, 400, nil)
	if !bytes.Equal(transfer("GET", base+"/"+file.ID, nil, 200), plain) {
		t.Fatal("file changed")
	}
	web.call("DELETE", base+"/"+file.ID, nil, 404, nil)
	if !bytes.Equal(transfer("GET", base+"/"+photo.ID, nil, 200), buf.Bytes()) {
		t.Fatal("original changed")
	}
	crop := obj{"x": 3, "y": 1, "width": 20, "height": 10}
	var next storage.Attachment
	web.call("POST", base+"/"+photo.ID+"/crop", crop, 200, &next)
	if next.ID != photo.ID || next.Value.Image.Small.Width != 20 || next.Value.Image.Preview.ID == photo.Value.Image.Preview.ID {
		t.Fatal(next)
	}
	web.call("PATCH", path+"/"+row.ID, obj{"version": row.Version, "values": obj{"picture": next.Value, "files": []string{}}}, 200, &row)
	transfer("GET", base+"/"+file.ID, nil, 404)
	transfer("GET", base+"/"+photo.Value.Image.Preview.ID, nil, 404)
	transfer("GET", base+"/"+next.Value.Image.Preview.ID, nil, 200)
	checkRecordImages(t, web, row.ID, roleID, inline.ID, next.Value, buf.Bytes(), transfer, legacyGet)
	web.call("PATCH", path+"/"+row.ID, obj{"version": row.Version, "values": obj{"body": nil}}, 200, &row)
	transfer("GET", base+"/"+inline.ID, nil, 404)
	checkTaskCover(t, web, transfer("POST", base+"?object=Task&name=art.png&field=banner", buf.Bytes(), 201))
	comment := upload("$comment&recordId="+row.ID, plain)
	var before records.AttachmentTreePage
	web.call("POST", tree, obj{"field": storage.CommentField}, 200, &before)
	if len(before.Items) != 0 || before.Total != nil {
		t.Fatal("staged file was listed", before)
	}
	web.call("POST", path+"/"+row.ID+"/comments", obj{"id": records.NewID(), "attachments": []string{comment.ID}}, 201, nil)
	transfer("GET", base+"/"+comment.ID, nil, 200)
	var after records.AttachmentTreePage
	web.call("POST", tree, obj{"field": storage.CommentField}, 200, &after)
	if len(after.Items) != 1 || after.Items[0].ID != comment.ID || after.Items[0].Kind != "file" {
		t.Fatal("published file missing", after)
	}
	if forms {
		draft := web.draft("Asset")
		prefix := path + "/drafts/" + draft
		staged := upload("files&draftId="+draft, plain)
		// A live draft may outlast the first SQL cleanup deadline.
		if _, err := pool.Exec(t.Context(), `UPDATE mpcrm_records.uploads SET expires_at=now()-interval '1 minute' WHERE id=$1`, staged.ID); err != nil {
			t.Fatal(err)
		}
		transfer("GET", base+"/"+staged.ID, nil, 200)
		embedded := upload("body&draftId="+draft, buf.Bytes())
		values := obj{"name": "From draft", "files": []string{staged.ID}, "body": rich(embedded.ID)}
		web.call("POST", path, obj{"values": values}, 400, nil)
		web.call("PATCH", prefix, obj{"revision": 1, "values": values}, 200, nil)
		web.call("POST", prefix+"/save", obj{"revision": 2}, 201, nil)
		transfer("GET", base+"/"+staged.ID, nil, 200)
		transfer("GET", base+"/"+embedded.ID, nil, 200)
		second := web.draft("Asset")
		discarded := upload("body&draftId="+second, buf.Bytes())
		abandoned := upload("files&draftId="+second, plain)
		web.call("DELETE", path+"/drafts/"+second+"?revision=1", nil, 204, nil)
		transfer("GET", base+"/"+discarded.ID, nil, 404)
		transfer("GET", base+"/"+abandoned.ID, nil, 404)
		transfer("POST", base+"?object=Asset&name=bad&field=files&draftId="+second, plain, 404)
	}
	orphan := upload("files", plain)
	web.call("DELETE", base+"/"+orphan.ID, nil, 204, nil)
	transfer("GET", base+"/"+orphan.ID, nil, 404)
	avatar := upload("$avatar", buf.Bytes())
	const profile = "/api/web/profile/avatar"
	web.call("PUT", profile, avatar.Value, 204, nil)
	var got struct{ Value *storage.ImageValue }
	web.call("GET", profile, nil, 200, &got)
	if got.Value == nil || got.Value.ID != avatar.ID {
		t.Fatal(got)
	}
	web.call("DELETE", profile, nil, 204, nil)
	transfer("GET", base+"/"+avatar.ID, nil, 404)
}

func checkTaskCover(t *testing.T, web recordHTTPFixture, upload []byte) {
	t.Helper()
	type obj = map[string]any
	var image storage.Attachment
	if err := json.Unmarshal(upload, &image); err != nil || image.Value == nil {
		t.Fatal(err)
	}
	var task records.Row
	web.call("POST", web.recordsPath("Task"), obj{"values": obj{"name": "Artwork", "banner": image.Value}}, 201, &task)
	for _, include := range []bool{false, true} {
		var page records.QueryPage
		web.call("POST", "/api/web/tasks/query", obj{
			"scope": "all", "fields": []string{"banner"}, "includeAvatar": false, "includeCover": include,
		}, 200, &page)
		if len(page.Items) != 1 || page.Items[0].ID != task.ID {
			t.Fatal(page)
		}
		row := page.Items[0]
		if (row.Cover != nil) != include || include && *row.Cover != image.Value.Image.Preview || row.Avatar != nil {
			t.Fatal("task cover projection", row)
		}
		if visible := row.RuleStates["banner"].Visible; visible == nil || !*visible || len(row.Values) != 1 || row.Values["name"] != nil {
			t.Fatal("missing visibility or leaked rule input", row)
		}
	}
	// A matching condition reverses the field's default visibility.
	web.call("PATCH", web.recordsPath("Task")+"/"+task.ID, obj{"version": task.Version, "values": obj{"name": "Hidden"}}, 200, nil)
	var hidden records.QueryPage
	web.call("POST", "/api/web/tasks/query", obj{"scope": "all", "fields": []string{"banner"}, "includeCover": true}, 200, &hidden)
	if len(hidden.Items) != 1 || hidden.Items[0].RuleStates["banner"].Visible == nil || *hidden.Items[0].RuleStates["banner"].Visible {
		t.Fatal("hidden task cover", hidden)
	}
}

func checkKeyUpload(t *testing.T, api recordHTTPFixture, transfer func(string, string, []byte, int) []byte) {
	const path = "/api/v1/attachments"
	body := []byte("api attachment")
	upload := transfer("POST", path+"?object=Asset&field=files&name=sample", body, 201)
	var v storage.Attachment
	if err := json.Unmarshal(upload, &v); err != nil || !records.ValidID(v.ID) {
		t.Fatal(string(upload), err)
	}
	api.call("POST", api.recordsPath("Asset"), map[string]any{"values": map[string]any{"name": "From API", "files": []string{v.ID}}}, 201, nil)
	if !bytes.Equal(transfer("GET", path+"/"+v.ID, nil, 200), body) {
		t.Fatal("bound payload")
	}
	transfer("GET", "/api/v1/storage/files/"+v.ID, nil, 404)
	transfer("POST", path+"?object=Asset&field=files&name=sample&draftId="+records.NewID(), body, 400)
}

func checkRecordImages(t *testing.T, web recordHTTPFixture, asset, roleID, embedded string, photo *storage.ImageValue, pngData []byte, transfer, apiTransfer func(string, string, []byte, int) []byte) {
	t.Helper()
	type obj = map[string]any
	const base = "/api/web/attachments"
	var image storage.Attachment
	data := transfer("POST", base+"?object=Poster&name=cover.png&field=banner", pngData, 201)
	if err := json.Unmarshal(data, &image); err != nil || image.Value == nil {
		t.Fatal(err)
	}
	var poster, order records.Row
	web.call("POST", web.recordsPath("Poster"), obj{"values": obj{"name": "Sunset", "banner": image.Value}}, 201, &poster)
	web.call("POST", web.recordsPath("Order"), obj{"values": obj{"name": "Example", "assetId": asset, "assets": []obj{{"id": asset}}, "posterId": poster.ID}}, 201, &order)
	tree := web.recordsPath("Order") + "/" + order.ID + "/attachment-tree"
	// The Asset appears in both relations. Its photo and inline image count once each, plus the Poster.
	var counted records.AttachmentTreePage
	web.call("POST", tree, obj{"includeTotal": true, "limit": 1}, 200, &counted)
	if counted.Total == nil || *counted.Total != 3 || len(counted.Items) != 1 || counted.NextOffset == nil {
		t.Fatal("unique graph total", counted)
	}
	expandFolder := func(q obj) []records.AttachmentTreeItem {
		t.Helper()
		var page records.AttachmentTreePage
		web.call("POST", tree, q, 200, &page)
		if page.MaxDepth != 4 || page.NextOffset != nil {
			t.Fatal(page)
		}
		return page.Items
	}
	if items := expandFolder(obj{"field": "assets"}); len(items) != 1 || items[0].Kind != "record" || items[0].ID != asset || items[0].Name != "One" {
		t.Fatal(items)
	}
	path := []obj{{"field": "asset", "object": "Asset", "id": asset}}
	if items := expandFolder(obj{"path": path}); len(items) < 2 || items[0].Kind != "image" || items[0].Field != "picture" || items[1].Field != "files" {
		t.Fatal(items)
	}
	if items := expandFolder(obj{"path": path, "field": "picture"}); len(items) != 1 || items[0].Kind != "file" || items[0].ID != photo.ID || items[0].Name != "sample" || items[0].Size == nil || *items[0].Size != int64(len(pngData)) {
		t.Fatal(items)
	}
	if items := expandFolder(obj{"path": path, "field": "files"}); len(items) != 0 {
		t.Fatal(items)
	}

	query := func(object string, q obj) records.Row {
		t.Helper()
		var page records.QueryPage
		web.call("POST", web.recordsPath(object)+"/query", q, 200, &page)
		if len(page.Items) != 1 {
			t.Fatal(page)
		}
		return page.Items[0]
	}
	small, preview := photo.Image.Small, image.Value.Image.Preview
	avatar := query("Asset", obj{"fields": []string{}})
	if len(avatar.Values) != 0 || avatar.Avatar == nil || *avatar.Avatar != small || avatar.Cover != nil {
		t.Fatal("empty projection should include only the avatar", avatar)
	}
	if v := query("Asset", obj{"fields": []string{}, "includeAvatar": false, "includeCover": true}); v.Avatar != nil || v.Cover != nil {
		t.Fatal(v)
	}
	if v := query("Poster", obj{"fields": []string{"name"}}); v.Avatar != nil || v.Cover != nil {
		t.Fatal(v)
	}
	if v := query("Poster", obj{"fields": []string{}, "includeCover": true}); v.Avatar != nil || v.Cover == nil || *v.Cover != preview || len(v.Values) != 0 {
		t.Fatal(v)
	}
	pick := query("Asset", obj{"candidateField": "asset", "source": obj{"object": "Order", "id": order.ID}})
	if pick.Avatar == nil || *pick.Avatar != small || pick.Values["picture"] != nil {
		t.Fatal("candidate", pick)
	}
	linked := query("Order", obj{"fields": []string{"asset", "assets", "poster"}, "includeCover": true})
	one, banner := linked.RelationAccess["asset"], linked.RelationAccess["poster"]
	if !one.CanOpen || one.Avatar == nil || *one.Avatar != small || one.Cover != nil || banner.Cover == nil || *banner.Cover != preview || banner.Avatar != nil {
		t.Fatal(linked)
	}
	many := linked.Values["assets"].([]any)[0].(obj)
	if many["avatar"].(obj)["id"] != small.ID || many["canOpen"] != true {
		t.Fatal(many)
	}
	var relation records.Row
	web.call("GET", web.recordsPath("Order")+"/"+order.ID+"/relations/poster?includeCover=true", nil, 200, &relation)
	if got := relation.RelationAccess["poster"].Cover; got == nil || *got != preview || len(relation.RelationAccess) != 1 {
		t.Fatal(relation)
	}
	var list records.QueryPage
	web.call("GET", web.recordsPath("Poster")+"?includeCover=true", nil, 200, &list)
	if len(list.Items) != 1 || list.Items[0].Cover == nil || *list.Items[0].Cover != preview {
		t.Fatal(list)
	}
	without := query("Order", obj{"includeAvatar": false})
	if without.RelationAccess["asset"].Avatar != nil || without.RelationAccess["poster"].Cover != nil || without.Values["assets"].([]any)[0].(obj)["avatar"] != nil {
		t.Fatal(without)
	}
	var results records.SearchPage
	web.call("POST", "/api/web/search", obj{"search": "Sunset", "includeCover": true}, 200, &results)
	if len(results.Items) != 1 || results.Items[0].Row.Cover == nil || *results.Items[0].Row.Cover != preview {
		t.Fatal(results)
	}
	// A readable target with a restricted image field cannot supply a preview.
	const acl = "/api/web/admin/acl/Asset"
	var policy metadata.ACLView
	web.call("GET", acl, nil, 200, &policy)
	limited := records.RoleGrant{RoleID: roleID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"picture": metadata.AccessOwn}}
	web.call("PUT", acl, obj{"revision": policy.Revision, "grants": append(grantsForRole(policy.ObjectACL, metadata.GeneralRoleID), limited)}, 204, nil)
	const endpoint = "/api/v1/attachments/"
	via := "?sourceObject=Order&sourceId=" + order.ID + "&sourceField="
	for _, path := range []string{"Asset/" + asset, "Order/" + order.ID} {
		var restricted records.Row
		if err := json.Unmarshal(apiTransfer("GET", "/api/v1/records/"+path, nil, 200), &restricted); err != nil {
			t.Fatal(err)
		}
		hint := restricted.RelationAccess["asset"]
		if restricted.Avatar != nil || restricted.Values["picture"] != nil || hint.Avatar != nil || (restricted.ID == order.ID && !hint.CanOpen) {
			t.Fatal(restricted)
		}
	}
	apiTransfer("GET", endpoint+small.ID+via+"asset", nil, 404)
	// Remove all target grants from the integration user. The active source
	// still permits display of the label and the small avatar alongside it.
	var now metadata.ACLView
	web.call("GET", acl, nil, 200, &now)
	web.call("PUT", acl, obj{"revision": now.Revision, "grants": grantsForRole(now.ObjectACL, metadata.GeneralRoleID)}, 204, nil)
	var closed records.Row
	raw := apiTransfer("GET", "/api/v1/records/Order/"+order.ID, nil, 200)
	if err := json.Unmarshal(raw, &closed); err != nil {
		t.Fatal(err)
	}
	hidden := closed.RelationAccess["asset"]
	if hidden.CanOpen || hidden.Avatar == nil || *hidden.Avatar != small || hidden.Cover != nil || closed.Values["assetId"] != nil || closed.Values["assetName"] != "One" {
		t.Fatal(closed)
	}
	m := closed.Values["assets"].([]any)[0].(obj)
	if m["canOpen"] != false || m["id"] != nil || m["avatar"].(obj)["id"] != small.ID {
		t.Fatal(m)
	}
	for _, key := range []string{"asset", "assets"} {
		raw := apiTransfer("GET", endpoint+small.ID+via+key, nil, 200)
		if _, err := png.Decode(bytes.NewReader(raw)); err != nil {
			t.Fatal(err)
		}
	}
	apiTransfer("GET", endpoint+embedded, nil, 403)
	apiTransfer("GET", endpoint+small.ID, nil, 403)
	for _, file := range []string{photo.ID, photo.Image.Preview.ID, preview.ID} {
		apiTransfer("GET", endpoint+file+via+"asset", nil, 404)
	}
	apiTransfer("GET", endpoint+small.ID+via+"poster", nil, 404)
	const orderACL = "/api/web/admin/acl/Order"
	var orderPolicy metadata.ACLView
	web.call("GET", orderACL, nil, 200, &orderPolicy)
	noName := records.RoleGrant{RoleID: roleID, Action: "read", Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{"assetName": metadata.AccessNone}}
	web.call("PUT", orderACL, obj{"revision": orderPolicy.Revision, "grants": append(grantsForRole(orderPolicy.ObjectACL, metadata.GeneralRoleID), noName)}, 204, nil)
	apiTransfer("GET", endpoint+small.ID+via+"asset", nil, 404)
	apiTransfer("GET", endpoint+small.ID+via+"assets", nil, 200)
	web.call("GET", orderACL, nil, 200, &now)
	orderPolicy.Revision = now.Revision
	web.call("PUT", orderACL, orderPolicy, 204, nil)
	web.call("PATCH", web.recordsPath("Order")+"/"+order.ID, obj{"version": order.Version, "values": obj{"assetId": nil}}, 200, nil)
	web.call("POST", tree, obj{"path": path, "field": "picture"}, 404, nil)
	apiTransfer("GET", endpoint+small.ID+via+"asset", nil, 404)
	current := web.get("Order", order.ID)
	web.call("POST", web.recordsPath("Order")+"/"+order.ID+"/archive", obj{"version": current.Version}, 204, nil)
	apiTransfer("GET", endpoint+small.ID+via+"assets", nil, 404)
	var trash records.QueryPage
	if err := json.Unmarshal(apiTransfer("GET", "/api/v1/records/Order/trash?includeCover=true", nil, 200), &trash); err != nil || len(trash.Items) != 1 {
		t.Fatal(trash, err)
	}
	// A trashed source cannot authorize a download via its label. An open
	// target still has its own independent download route.
	member := trash.Items[0].Values["assets"].([]any)[0].(obj)
	if member["avatar"] != nil || member["name"] != "One" || trash.Items[0].RelationAccess["poster"].Cover == nil {
		t.Errorf("unexpected relation images in trash: %v", trash)
	}
	web.call("POST", web.recordsPath("Poster")+"/"+poster.ID+"/archive", obj{"version": poster.Version}, 204, nil)
	transfer("GET", base+"/"+preview.ID, nil, 404)
	var posters records.QueryPage
	web.call("GET", web.recordsPath("Poster")+"/trash?includeCover=true", nil, 200, &posters)
	if len(posters.Items) != 1 || posters.Items[0].Cover != nil {
		t.Fatal("trash must not advertise an unavailable download", posters)
	}
	web.call("GET", acl, nil, 200, &now)
	policy.Revision = now.Revision
	web.call("PUT", acl, policy, 204, nil)
}
