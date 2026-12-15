package transfer

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"mpcrm/internal/core/records"
)

func TestStrictLegacyManifest(t *testing.T) {
	makeZip := func(version int, path, key string, tamper, duplicate, extra bool) []byte {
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
		payload := []byte("{}")
		sum := fmt.Sprintf("%x", sha256.Sum256(payload))
		if tamper {
			payload = []byte("[]")
		}
		entry := map[string]any{"key": key, "path": path, "sha256": sum}
		put(path, payload)
		entries := []any{entry}
		if duplicate {
			put("sections/1", payload)
			entries = append(entries, map[string]any{"key": key, "path": "sections/1", "sha256": sum})
		}
		if extra {
			put("unknown", payload)
		}
		manifest, _ := json.Marshal(map[string]any{"format": "MP_CRM", "version": version, "entries": entries})
		put("manifest.json", manifest)
		if err := z.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	const key = "records:Order"
	const path = "sections/0"
	ok, err := Decode(makeZip(1, path, key, false, false, false))
	if err != nil || string(ok.sections[key]) != "{}" {
		t.Fatal(err)
	}
	for i, b := range [][]byte{makeZip(2, path, key, false, false, false), makeZip(1, "../data", key, false, false, false), makeZip(1, path, key, true, false, false), makeZip(1, path, key, false, true, false), makeZip(1, path, key, false, false, true), makeZip(1, path, "", false, false, false), []byte("not zip")} {
		if _, err := Decode(b); err == nil {
			t.Errorf("accepted invalid archive %d", i)
		}
	}
}

func TestImportOrderPreservesCycles(t *testing.T) {
	rows := map[string]imported{}
	for i := range records.MaxRequestRecords + 2 {
		id := fmt.Sprintf("%03d", i)
		row := imported{node: records.Node{ID: id}}
		target := i + 1
		if i == records.MaxRequestRecords+1 {
			// The last two records refer to one another.
			target = i - 1
		}
		row.links = []records.Ref{{ID: fmt.Sprintf("%03d", target)}}
		rows[id] = row
	}
	pages, err := orderRows(rows)
	if err != nil || len(pages) != 2 || pages[1][len(pages[1])-1].ID != "000" || len(pages[0]) < 2 || !slices.ContainsFunc(pages[0][:2], func(n records.Node) bool { return n.ID == fmt.Sprintf("%03d", records.MaxRequestRecords) }) {
		t.Fatal(err, pages)
	}
	last := rows[fmt.Sprintf("%03d", records.MaxRequestRecords+1)]
	last.links[0].ID = "000"
	if _, err := orderRows(rows); err == nil {
		t.Fatal("split oversized required cycle")
	}
}
