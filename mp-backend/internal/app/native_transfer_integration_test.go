package app

import (
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func testNativeTransfer(t *testing.T, web recordHTTPFixture) {
	web.T = t
	web.idempotencyKey = ""
	const route = "/api/web/admin/configuration/"
	const key = "TransferItem"
	type objectMap = map[string]any
	id := records.NewID()
	pack := objectMap{
		"format": "mpcrm.configuration", "version": 1,
		"objects": objectMap{key: objectMap{"fields": objectMap{"amount": objectMap{"type": "decimal"}}}},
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
	var exported transfer.Package
	web.call("POST", route+"export", objectMap{"objects": []string{key}, "records": map[string][]string{key: {id}}}, 200, &exported)
	if len(exported.Objects) != 1 || len(exported.Records) != 1 || exported.Records[0].ID != id || exported.Records[0].Values["amount"] != "745.12" || len(exported.Records[0].Values) != 2 {
		t.Fatal("unexpected portable values", exported)
	}
	var duplicate transfer.NativeReview
	web.call("POST", route+"preview", objectMap{"package": exported}, 200, &duplicate)
	if duplicate.Digest != "" || len(duplicate.Matches[id]) == 0 || !duplicate.Matches[id][0].Unique {
		t.Fatal("repeat import missed UUID", duplicate)
	}
}
