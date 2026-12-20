package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"testing"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func testNativeTransfer(t *testing.T, web recordHTTPFixture, credentials map[string]string) {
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
	web.call("POST", route+"export", objectMap{"records": map[string][]string{key: {records.NewID()}}}, 400, nil)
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

	// Loading an authored definition in the object editor is a read.
	web.call("POST", route+"export", objectMap{"objects": []string{key}, "sourceOnly": true}, 200, nil)
	web.call("POST", route+"export", objectMap{"objects": []string{key}, "sourceOnly": true, "records": map[string][]string{key: {id}}}, 400, nil)

	// A fresh session must find a receipt for each command, including a
	// rejected replay. Neither preview made a transfer.
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	web.client = &http.Client{Jar: jar, Timeout: 10 * time.Second}
	web.csrf = ""
	var auth struct{ CSRFToken string }
	web.call("POST", "/api/web/iam/login/challenge", nil, 200, &auth)
	web.csrf = auth.CSRFToken
	web.call("POST", "/api/web/iam/login", credentials, 200, &auth)
	web.csrf = auth.CSRFToken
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
