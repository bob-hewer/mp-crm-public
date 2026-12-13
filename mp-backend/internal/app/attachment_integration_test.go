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

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

func checkBoundUploads(t *testing.T, web recordHTTPFixture, rawID string, legacyGet func(string, string, []byte, int) []byte, forms bool, pool *pgxpool.Pool) {
	type obj = map[string]any
	const base = "/api/web/attachments"
	const manager = "/api/web/admin/metadata"
	var catalog struct{ Revision string }
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, obj{"revision": catalog.Revision, "objects": obj{
		"Asset": obj{"fields": obj{"picture": obj{"type": "image"}, "files": obj{"type": "attachments"}}},
	}}, 200, nil)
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
	photo := upload("picture", buf.Bytes())
	if photo.Value == nil || photo.Value.Image.Width != 60 {
		t.Fatal(photo)
	}
	path := web.recordsPath("Asset")
	web.call("POST", path, obj{"values": obj{"name": "bad", "files": []string{file.ID, rawID}}}, 400, nil)
	tampered := *photo.Value
	tampered.Image.Crop.Width = 1
	web.call("POST", path, obj{"values": obj{"name": "bad", "picture": tampered}}, 400, nil)
	var row records.Row
	web.call("POST", path, obj{"values": obj{"name": "One", "files": []string{file.ID}, "picture": photo.Value}}, 201, &row)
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
	comment := upload("$comment&recordId="+row.ID, plain)
	web.call("POST", path+"/"+row.ID+"/comments", obj{"id": records.NewID(), "attachments": []string{comment.ID}}, 201, nil)
	transfer("GET", base+"/"+comment.ID, nil, 200)
	if forms {
		draft := web.draft("Asset")
		prefix := path + "/drafts/" + draft
		staged := upload("files&draftId="+draft, plain)
		// A live draft may outlast the first SQL cleanup deadline.
		if _, err := pool.Exec(t.Context(), `UPDATE mpcrm_records.uploads SET expires_at=now()-interval '1 minute' WHERE id=$1`, staged.ID); err != nil {
			t.Fatal(err)
		}
		transfer("GET", base+"/"+staged.ID, nil, 200)
		values := obj{"name": "From draft", "files": []string{staged.ID}}
		web.call("POST", path, obj{"values": values}, 400, nil)
		web.call("PATCH", prefix, obj{"revision": 1, "values": values}, 200, nil)
		web.call("POST", prefix+"/save", obj{"revision": 2}, 201, nil)
		transfer("GET", base+"/"+staged.ID, nil, 200)
		second := web.draft("Asset")
		abandoned := upload("files&draftId="+second, plain)
		web.call("DELETE", path+"/drafts/"+second+"?revision=1", nil, 204, nil)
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
