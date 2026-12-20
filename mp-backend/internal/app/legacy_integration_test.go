package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"os"
	"slices"
	"testing"
)

// Synthetic ZIP written by the old Python encode_archive with the factory
// ExampleContact example and an order pointing to that contact by UUID.
func testLegacyImport(t *testing.T, web recordHTTPFixture) {
	web.T = t
	web.idempotencyKey = ""
	data, err := os.ReadFile("testdata/legacy-v1.zip")
	if err != nil {
		t.Fatal(err)
	}
	type result struct {
		Digest, Revision      string
		Selected, Unsupported []string
		Records               int
	}
	send := func(op string, status int) result {
		req, err := http.NewRequestWithContext(t.Context(), "POST", web.addr+"/api/web/admin/imports/legacy/"+op, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/zip")
		req.Header.Set("Origin", graphOrigin)
		req.Header.Set("X-CSRF-Token", web.csrf)
		resp, err := web.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != status {
			var detail map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&detail)
			t.Fatalf("%s got %d want %d %v", op, resp.StatusCode, status, detail)
		}
		var out result
		if status == 200 {
			if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	inventory := send("sections", 200)
	if len(inventory.Selected) != 4 || len(inventory.Unsupported) != 1 || inventory.Digest != "" {
		t.Fatal(inventory)
	}
	original := data
	data = legacyConflict(t)
	conflict := send("preview", 200)
	send("apply?digest="+conflict.Digest, 400)
	web.call("GET", web.recordsPath("ConflictItem")+"/schema", nil, 404, nil)
	data = original
	before := send("preview", 200)
	if before.Revision != conflict.Revision {
		t.Fatal("failed archive advanced the catalog")
	}
	if before.Records != 2 || len(before.Selected) != 4 || len(before.Unsupported) != 1 || before.Unsupported[0] != "navigation" || len(before.Digest) != 64 {
		t.Fatal(before)
	}
	order := "6a0a15ba-8803-4775-ac5e-2741cb214b7b"
	buyer := "78a0360e-bb4f-4ec1-b7b8-ab9edc3d53de"
	web.call("GET", web.recordsPath("ArchiveOrder")+"/"+order, nil, 404, nil)
	send("apply?digest="+before.Digest, 400)
	query := "?section=entity:ArchiveOrder&section=entity:ExampleContact&section=records:ArchiveOrder&section=records:ExampleContact"
	preview := send("preview"+query, 200)
	send("apply"+query+"&digest="+string(bytes.Repeat([]byte("0"), 64)), 409)
	after := send("apply"+query+"&digest="+preview.Digest, 200)
	if before.Revision == after.Revision || after.Records != 2 {
		t.Fatal(after)
	}
	got := web.get("ArchiveOrder", order)
	contact := web.get("ExampleContact", buyer)
	if got.Values["buyerId"] != buyer || contact.Values["credit"] != "0.25" || contact.Values["name"] != "Ирина" || got.Version != 1 {
		t.Fatal(got, contact)
	}
	send("apply"+query+"&digest="+preview.Digest, 409)
	send("preview?section=records:ExampleContact", 409)
	data[45] ^= 1
	send("preview", 400)
	// The selected upload can be interrupted after a successful preview.
	send("apply"+query+"&digest="+preview.Digest, 400)
	var history []json.RawMessage
	web.call("GET", "/api/web/admin/configuration/history", nil, 200, &history)
	if len(history) != 6 {
		t.Fatalf("expected six ZIP commands, got %d", len(history))
	}
	checkTransferReceipt(t, history[0], "legacy", "invalid_archive", 0, 0)
	history = history[1:]
	checkTransferReceipt(t, history[0], "legacy", "import_conflict", 0, 0)
	checkTransferReceipt(t, history[1], "legacy", "", 2, 2)
	checkTransferReceipt(t, history[2], "legacy", "import_conflict", 0, 0)
	checkTransferReceipt(t, history[3], "legacy", "invalid_import", 0, 0)
	checkTransferReceipt(t, history[4], "legacy", "invalid_import", 0, 0)
}

// The first row is valid. The second violates a new unique key when the
// publication has already created its table. Neither row may survive.
func legacyConflict(t *testing.T) []byte {
	t.Helper()
	buf := new(bytes.Buffer)
	z := zip.NewWriter(buf)
	put := func(path string, data []byte) {
		w, err := z.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	sections := map[string]any{
		"entity:ConflictItem": json.RawMessage(`{"formatVersion":2,"key":"ConflictItem","persistence":"physical","titleField":"name","fields":{"name":{"type":"short_text","required":true}},"indexes":[{"key":"byName","fields":["name"],"unique":true}]}`),
	}
	rows := map[string]any{}
	for _, id := range []string{"78a0360e-bb4f-4ec1-b7b8-ab9edc3d53de", "6a0a15ba-8803-4775-ac5e-2741cb214b7b"} {
		rows[id] = map[string]any{"identity": map[string]any{"id": id, "deleted_at": nil}, "values": map[string]any{"record_id": id, "name": "same"}, "relations": map[string]any{}}
	}
	sections["records:ConflictItem"] = rows
	var entries []map[string]string
	for i, key := range slices.Sorted(maps.Keys(sections)) {
		data, err := json.Marshal(sections[key])
		if err != nil {
			t.Fatal(err)
		}
		path := fmt.Sprintf("sections/%d", i)
		put(path, data)
		entries = append(entries, map[string]string{"key": key, "path": path, "sha256": fmt.Sprintf("%x", sha256.Sum256(data))})
	}
	manifest, _ := json.Marshal(map[string]any{"format": "MP_CRM", "version": 1, "entries": entries})
	put("manifest.json", manifest)
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
