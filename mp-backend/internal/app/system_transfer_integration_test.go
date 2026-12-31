package app

import (
	"crypto/rand"
	"encoding/json"
	"net/http/cookiejar"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

const systemRoute = "/api/web/admin/configuration/"

func loginAfterTransfer(t *testing.T, target recordHTTPFixture, credentials map[string]string) recordHTTPFixture {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := *target.client
	client.Jar = jar
	target.client = &client
	target.csrf = ""
	var session struct{ CSRFToken string }
	target.call("POST", "/api/web/iam/login/challenge", nil, 200, &session)
	target.csrf = session.CSRFToken
	target.call("POST", "/api/web/iam/login", credentials, 200, &session)
	target.csrf = session.CSRFToken
	return target
}

func TestSystemTransferThroughBrowser(t *testing.T) {
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	type obj = map[string]any
	var row records.Row
	source.web.call("POST", source.web.recordsPath("Group"), obj{"values": obj{"name": "Transferred group"}}, 201, &row)
	const meta = "/api/web/admin/metadata"
	var revision struct{ Revision string }
	target.web.call("GET", meta, nil, 200, &revision)
	target.web.call("POST", meta, obj{"revision": revision.Revision, "objects": obj{
		"Dormant": obj{"fields": obj{"budget": obj{"type": "integer"}}},
		"Task":    obj{"fields": obj{"details": obj{"type": "long_text"}}},
	}}, 200, nil)
	var local records.Row
	target.web.call("POST", target.web.recordsPath("Dormant"), obj{"values": obj{"name": "Local only", "budget": 21}}, 201, &local)
	password := rand.Text()
	var pack json.RawMessage
	source.web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	for _, secret := range []string{password, source.credentials["login"], row.ID, "Transferred group", "argon2id"} {
		if strings.Contains(string(pack), secret) {
			t.Fatal("system package contains unprotected data")
		}
	}
	body := obj{"package": pack, "password": rand.Text()}
	var failure struct{ Issues []records.FieldError }
	target.web.call("POST", systemRoute+"preview", body, 400, &failure)
	if len(failure.Issues) != 1 || failure.Issues[0].Code != "system_password" {
		t.Fatal("missing archive diagnosis", failure)
	}
	body["password"] = password
	var review transfer.NativeReview
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Digest) != 64 {
		t.Fatal("missing confirmation")
	}
	if review.Losses == nil || !slices.Equal(review.Losses.Objects, []string{"Dormant"}) || !slices.Contains(review.Losses.Fields, "Task.details") || !slices.Equal(review.Losses.Records["Dormant"], []string{local.ID}) || len(review.Losses.Records["Role"]) > 0 {
		t.Fatalf("wrong loss preview: %+v", review.Losses)
	}
	target.web.get("Dormant", local.ID)
	body["digest"] = review.Digest
	var late records.Row
	target.web.call("POST", target.web.recordsPath("Dormant"), obj{"values": obj{"name": "After preview"}}, 201, &late)
	target.web.call("POST", systemRoute+"apply", body, 409, nil)
	target.web.get("Dormant", late.ID)
	delete(body, "digest")
	review = transfer.NativeReview{}
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Losses.Records["Dormant"]) != 2 {
		t.Fatal("stale preview after rejection")
	}
	body["digest"] = review.Digest
	target.web.call("POST", systemRoute+"apply", body, 200, nil)
	target.web.call("GET", "/api/web/admin/metadata", nil, 401, nil)
	if err := target.store.LoadAccepted(target.ctx); err != nil {
		t.Fatal(err)
	}
	restored := loginAfterTransfer(t, target.web, source.credentials)
	restored.call("GET", "/api/web/admin/metadata", nil, 200, nil)
	restored.call("GET", restored.recordsPath("Dormant")+"/schema", nil, 404, nil)
	delete(body, "digest")
	review = transfer.NativeReview{}
	restored.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) != 0 || len(review.Losses.Records)+len(review.Losses.Objects)+len(review.Losses.Fields) != 0 {
		t.Fatalf("identical package conflicted: %+v %+v", review.Differences, review.Losses)
	}
	if got := restored.get("Group", row.ID); got.Values["name"] != "Transferred group" || got.Version != row.Version {
		t.Fatal("record not restored", got)
	}
}
